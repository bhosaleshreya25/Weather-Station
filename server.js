const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const { MongoClient } = require("mongodb");

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENWEATHER_API_KEY;
const MONGO_URI = process.env.MONGODB_URI;
const DB_NAME = process.env.MONGODB_DB || "weather_station";

let collection;

app.use(express.json());
app.use(express.static(__dirname));

async function connectDB() {
    if (!MONGO_URI) {
        console.log("MongoDB Atlas not configured.");
        return;
    }

    const client = new MongoClient(MONGO_URI);
    await client.connect();

    collection = client.db(DB_NAME).collection("weather_records");
    console.log("MongoDB Atlas connected.");
}

app.get("/api/health", (req, res) => {
    res.json({
        status: "Running",
        database: collection ? "Connected" : "Not connected"
    });
});

app.get("/api/sample", async (req, res) => {
    try {
        const file = path.join(__dirname, "weather.json");
        const data = await fs.readFile(file, "utf8");
        res.json(JSON.parse(data));
    } catch (err) {
        res.status(500).json({ error: "Could not read weather.json" });
    }
});

app.get("/api/weather", async (req, res) => {
    const city = String(req.query.city || "Pune").trim();

    if (!city) {
        return res.status(400).json({ error: "Enter a city name." });
    }

    if (!API_KEY) {
        return res.status(500).json({
            error: "OPENWEATHER_API_KEY is not configured."
        });
    }

    try {
        const url =
            "https://api.openweathermap.org/data/2.5/weather" +
            `?q=${encodeURIComponent(city)}` +
            `&appid=${API_KEY}&units=metric`;

        const response = await fetch(url);
        const data = await response.json();

        if (!response.ok) {
            return res.status(response.status).json({
                error: data.message || "Weather request failed."
            });
        }

        const weather = {
            city: data.name,
            country: data.sys.country,
            temperature: data.main.temp,
            feels_like: data.main.feels_like,
            humidity: data.main.humidity,
            pressure: data.main.pressure,
            description: data.weather[0].description,
            icon: data.weather[0].icon,
            wind_speed: data.wind.speed,
            recorded_at: new Date()
        };

        if (collection) {
            try {
                await collection.insertOne(weather);
            } catch (err) {
                console.error("Atlas save failed:", err.message);
            }
        }

        res.json(weather);
    } catch (err) {
        res.status(500).json({
            error: "Could not retrieve weather data."
        });
    }
});

app.get("/api/history", async (req, res) => {
    if (!collection) {
        return res.status(503).json({
            error: "Connect MongoDB Atlas to view history."
        });
    }

    const city = String(req.query.city || "").trim();
    const limit = Math.min(
        Math.max(parseInt(req.query.limit, 10) || 10, 1),
        100
    );

    try {
        const filter = city
            ? {
                city: {
                    $regex: city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
                    $options: "i"
                }
            }
            : {};

        const records = await collection
            .find(filter)
            .sort({ recorded_at: -1 })
            .limit(limit)
            .toArray();

        res.json(records);
    } catch (err) {
        res.status(500).json({ error: "Could not load history." });
    }
});

async function startServer() {
    try {
        await connectDB();
    } catch (err) {
        console.error("Atlas connection failed:", err.message);
    }

    app.listen(PORT, () => {
        console.log(`Weather Station: http://localhost:${PORT}`);
    });
}

startServer();
