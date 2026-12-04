process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.DATABASE_URL = "postgres://unused";
process.env.PUBLIC_URL = "https://oi.test";
process.env.LINQ_API_V3_API_KEY = "test"; process.env.LINQ_WEBHOOK_SECRET = "whsec_" + Buffer.from("k".repeat(24)).toString("base64");
