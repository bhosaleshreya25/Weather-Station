
const express = require("express");
const path = require("path");
const { MongoClient } = require("mongodb");

const app = express();

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENWEATHER_API_KEY;
const MONGO_URI = process.env.MONGODB_URI;
const DB_NAME = process.env.MONGODB_DB || "weather_station";

const CACHE_DURATION = 5 * 60 * 1000;
const weatherCache = new Map();

let collection;

app.disable("x-powered-by");

app.use((req, res, next) => {
    const start = Date.now();

    res.on("finish", () => {
        console.log(
            `[${new Date().toISOString()}] ${req.method} ${req.path} ${res.statusCode} - ${Date.now() - start}ms`
        );
    });

    next();
});

app.use(express.json({ limit: "10kb" }));

app.use(express.urlencoded({
    extended: false,
    limit: "10kb"
}));

async function connectDB() {
    if (!MONGO_URI) {
        console.log("Running without MongoDB.");
        return;
    }

    const client = new MongoClient(MONGO_URI, {
        serverSelectionTimeoutMS: 5000
    });

    await client.connect();

    collection = client
        .db(DB_NAME)
        .collection("weather_records");

    console.log("MongoDB Atlas connected.");
}

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/style.css", (req, res) => {
    res.sendFile(path.join(__dirname, "style.css"));
});

app.get("/favicon.ico", (req, res) => {
    res.status(204).end();
});

app.get("/api/health", (req, res) => {
    res.status(200).json({
        status: "Running",
        database: collection ? "Connected" : "Not connected",
        weather_api: API_KEY ? "Configured" : "Not configured"
    });
});

function validateCity(req, res, next) {
    const city = req.body?.city;

    if (typeof city !== "string" || !city.trim()) {
        return res.status(400).json({
            error: "City name is required."
        });
    }

    const cleanCity = city.trim();

    if (cleanCity.length < 2 || cleanCity.length > 60) {
        return res.status(400).json({
            error: "City name must contain 2 to 60 characters."
        });
    }

    if (
        !/^[\p{L}\p{M} .'-]+$/u.test(cleanCity) ||
        !/\p{L}/u.test(cleanCity)
    ) {
        return res.status(400).json({
            error: "Enter a valid city name."
        });
    }

    req.validatedCity = cleanCity;

    next();
}

function formatTimezone(offset) {
    const sign = offset >= 0 ? "+" : "-";

    const hours = String(
        Math.floor(Math.abs(offset) / 3600)
    ).padStart(2, "0");

    const minutes = String(
        Math.floor((Math.abs(offset) % 3600) / 60)
    ).padStart(2, "0");

    return `UTC${sign}${hours}:${minutes}`;
}

function countryName(code) {
    if (!code) return "";

    try {
        const names = new Intl.DisplayNames(
            ["en"],
            { type: "region" }
        );

        return names.of(code) || code;

    } catch {
        return code;
    }
}

function formatCondition(condition) {
    if (!condition) return "Unknown";

    return condition
        .split(" ")
        .map(word =>
            word.charAt(0).toUpperCase() + word.slice(1)
        )
        .join(" ");
}

app.post("/api/weather", validateCity, async (req, res) => {
    const city = req.validatedCity;
    const cacheKey = city.toLowerCase();

    if (!API_KEY) {
        console.error("OpenWeatherMap API key is missing.");

        return res.status(503).json({
            error: "Weather API key is not configured."
        });
    }

    const cached = weatherCache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
        console.log(`Cache hit: ${city}`);

        return res.status(200).json(cached.data);
    }

    try {
        console.log(`Searching weather for: ${city}`);

        const weatherURL = new URL(
            "https://api.openweathermap.org/data/2.5/weather"
        );

        weatherURL.search = new URLSearchParams({
            q: city,
            appid: API_KEY,
            units: "metric"
        }).toString();

        const response = await fetch(weatherURL, {
            method: "GET",
            headers: {
                Accept: "application/json"
            },
            signal: AbortSignal.timeout(15000)
        });

        console.log(
            `OpenWeatherMap API: HTTP ${response.status}`
        );

        if (response.status === 401) {
            return res.status(502).json({
                error: "Weather API key is invalid or not activated yet."
            });
        }

        if (response.status === 404) {
            return res.status(404).json({
                error: "City not found. Try another city."
            });
        }

        if (response.status === 429) {
            return res.status(503).json({
                error: "Weather API limit reached. Try again later."
            });
        }

        if (!response.ok) {
            return res.status(502).json({
                error: "Weather service unavailable."
            });
        }

        const data = await response.json();

        if (
            !data.main ||
            !data.wind ||
            !data.weather?.length ||
            !Number.isFinite(data.main.temp) ||
            !Number.isFinite(data.main.humidity) ||
            !Number.isFinite(data.wind.speed) ||
            !Number.isFinite(data.dt)
        ) {
            return res.status(502).json({
                error: "Weather data is incomplete."
            });
        }

        const offset = data.timezone || 0;

        const localTime = new Date(
            (data.dt + offset) * 1000
        ).toISOString().slice(0, 19);

        const weather = {
            city: data.name,
            country: countryName(data.sys?.country),
            temperature: Number(data.main.temp.toFixed(1)),
            humidity: data.main.humidity,
            condition: formatCondition(
                data.weather[0].description ||
                data.weather[0].main
            ),
            wind_speed: Number(
                (data.wind.speed * 3.6).toFixed(1)
            ),
            weather_time: localTime,
            timezone: formatTimezone(offset),
            recorded_at: new Date()
        };

        for (const [key, value] of weatherCache) {
            if (Date.now() - value.timestamp >= CACHE_DURATION) {
                weatherCache.delete(key);
            }
        }

        if (weatherCache.size >= 500) {
            weatherCache.delete(
                weatherCache.keys().next().value
            );
        }

        weatherCache.set(cacheKey, {
            data: weather,
            timestamp: Date.now()
        });

        if (collection) {
            try {
                await collection.insertOne({
                    ...weather
                });

                console.log("Weather record saved.");

            } catch (error) {
                console.error(
                    "Database save failed:",
                    error.message
                );
            }
        }

        console.log(
            `Weather retrieved successfully for ${weather.city}`
        );

        return res.status(200).json(weather);

    } catch (error) {
        console.error(
            "Weather API Error:",
            error.name,
            error.message
        );

        if (
            error.name === "TimeoutError" ||
            error.name === "AbortError"
        ) {
            return res.status(504).json({
                error: "Weather request timed out. Please try again."
            });
        }

        return res.status(502).json({
            error: "Unable to retrieve weather data. Please try again."
        });
    }
});

app.get("/api/history", async (req, res, next) => {
    if (!collection) {
        return res.status(503).json({
            error: "MongoDB Atlas is not configured."
        });
    }

    try {
        const records = await collection
            .find({})
            .sort({ recorded_at: -1 })
            .limit(10)
            .toArray();

        return res.status(200).json(records);

    } catch (error) {
        next(error);
    }
});

app.use((req, res) => {
    res.status(404).json({
        error: "404 - Route not found."
    });
});

app.use((err, req, res, next) => {
    console.error("Server Error:", err.message);

    if (res.headersSent) {
        return next(err);
    }

    const status =
        err.status >= 400 && err.status < 500
            ? err.status
            : 500;

    res.status(status).json({
        error: status === 500
            ? "Internal Server Error."
            : "Invalid request."
    });
});

async function startServer() {
    try {
        await connectDB();

    } catch (error) {
        console.error(
            "MongoDB connection failed:",
            error.message
        );
    }

    console.log(
        API_KEY
            ? "OpenWeatherMap API key configured."
            : "OpenWeatherMap API key missing."
    );

    const server = app.listen(PORT, "0.0.0.0", () => {
        console.log(
            `Weather Station: http://localhost:${PORT}`
        );
    });

    server.on("error", error => {
        if (error.code === "EADDRINUSE") {
            console.error(
                `Port ${PORT} is already in use.`
            );
        } else {
            console.error(
                "Server startup failed:",
                error.message
            );
        }

        process.exit(1);
    });
}

startServer();
