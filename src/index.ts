// Vercel's Hono preset needs the entrypoint itself to import hono.
import { Hono } from "hono";
import { app as routes } from "./server/app.js";

const app = new Hono();
app.route("/", routes);

export default app;
