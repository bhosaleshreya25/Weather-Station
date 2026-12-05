
const express = require("express");
const path = require("path");
const { MongoClient } = require("mongodb");

const app = express();
const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGODB_URI;
const DB_NAME = process.env.MONGODB_DB || "weather_station";

let collection;

app.use((req, res, next) => {
    console.log(
        `[${new Date().toISOString()}] ${req.method} ${req.path}`
    );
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

app.get("/api/health", (req, res) => {
    res.status(200).json({
        status: "Running",
        database: collection ? "Connected" : "Not connected"
    });
});

function weatherCondition(code) {
    if (code === 0) return "Clear sky";
    if (code === 1) return "Mainly clear";
    if (code === 2) return "Partly cloudy";
    if (code === 3) return "Overcast";

    if ([45, 48].includes(code))
        return "Foggy";

    if ([51, 53, 55, 56, 57].includes(code))
        return "Drizzle";

    if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code))
        return "Rainy";

    if ([71, 73, 75, 77, 85, 86].includes(code))
        return "Snowy";

    if ([95, 96, 99].includes(code))
        return "Thunderstorm";

    return "Unknown condition";
}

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

app.post("/api/weather", validateCity, async (req, res, next) => {
    const city = req.validatedCity;

    try {
        const geoURL =
            "https://geocoding-api.open-meteo.com/v1/search" +
            `?name=${encodeURIComponent(city)}` +
            "&count=1&language=en&format=json";

        const geoResponse = await fetch(geoURL, {
            signal: AbortSignal.timeout(10000)
        });

        if (!geoResponse.ok) {
            return res.status(502).json({
                error: "Location service unavailable."
            });
        }

        const geoData = await geoResponse.json();

        if (!geoData.results || geoData.results.length === 0) {
            return res.status(404).json({
                error: "City not found. Try another city."
            });
        }

        const place = geoData.results[0];

        const weatherURL =
            "https://api.open-meteo.com/v1/forecast" +
            `?latitude=${place.latitude}` +
            `&longitude=${place.longitude}` +
            "&current=temperature_2m,relative_humidity_2m," +
            "weather_code,wind_speed_10m" +
            "&temperature_unit=celsius" +
            "&wind_speed_unit=kmh" +
            "&timezone=auto";

        const weatherResponse = await fetch(weatherURL, {
            signal: AbortSignal.timeout(10000)
        });

        if (!weatherResponse.ok) {
            return res.status(502).json({
                error: "Weather service unavailable."
            });
        }

        const weatherData = await weatherResponse.json();
        const current = weatherData.current;

        if (
            !current ||
            !Number.isFinite(current.temperature_2m) ||
            !Number.isFinite(current.relative_humidity_2m) ||
            !Number.isFinite(current.wind_speed_10m) ||
            typeof current.time !== "string"
        ) {
            return res.status(502).json({
                error: "Weather data is incomplete or unavailable."
            });
        }

        const weather = {
            city: place.name,
            country: place.country || "",
            temperature: current.temperature_2m,
            humidity: current.relative_humidity_2m,
            condition: weatherCondition(current.weather_code),
            wind_speed: current.wind_speed_10m,
            weather_time: current.time,
            timezone: weatherData.timezone,
            recorded_at: new Date()
        };

        if (collection) {
            try {
                await collection.insertOne(weather);
                console.log("Weather record saved.");
            } catch (err) {
                console.error(
                    "Database save failed:",
                    err.message
                );
            }
        }

        res.status(200).json(weather);

    } catch (err) {
        if (
            err.name === "TimeoutError" ||
            err.name === "AbortError" ||
            err instanceof TypeError ||
            err instanceof SyntaxError
        ) {
            return res.status(502).json({
                error: "Unable to retrieve data from the weather service."
            });
        }

        next(err);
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

        res.status(200).json(records);

    } catch (err) {
        next(err);
    }
});

app.use((req, res) => {
    res.status(404).json({
        error: "404 - Route not found."
    });
});

app.use((err, req, res, next) => {
    console.error(err.message);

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
    } catch (err) {
        console.error(
            "MongoDB connection failed:",
            err.message
        );
    }

    app.listen(PORT, "0.0.0.0", () => {
        console.log(
            `Weather Station: http://localhost:${PORT}`
        );
    });
}

startServer();
