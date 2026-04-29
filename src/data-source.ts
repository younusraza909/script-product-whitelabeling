import "reflect-metadata";
import { DataSource } from "typeorm";
import "dotenv/config";
import { FlyerProduct } from "./entities/flyer-products.entity.js";
import { FlyerCategory } from "./entities/flyer-categories.entity.js";

export const AppDataSource = new DataSource({
    type: "postgres",
    host: process.env.FLYER_DATABASE_HOST,
    port: parseInt(process.env.FLYER_DATABASE_PORT || "5432"),
    username: process.env.FLYER_DATABASE_USER,
    password: process.env.FLYER_DATABASE_PASSWORD,
    database: process.env.FLYER_DATABASE_NAME,
    synchronize: false, // DO NOT SYNCHRONIZE
    logging: false,
    ssl: {
        rejectUnauthorized: false,
    },
    entities: [FlyerProduct, FlyerCategory],
    migrations: [],
    subscribers: [],
});
