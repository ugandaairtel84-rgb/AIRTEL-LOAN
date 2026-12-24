
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "20kb" }));

// Connect to PostgreSQL when DATABASE_URL is configured.
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("localhost")
        ? false
        : { rejectUnauthorized: false }
    })
  : null;

// Temporary storage is for testing only.
// Data is lost when the server restarts.
const temporaryApplications = new Map();

function createReference() {
  return "APP-" + crypto.randomBytes(4).toString("hex").toUpperCase();
}

async function initializeDatabase() {
  if (!pool) {
    console.warn("DATABASE_URL is missing. Using temporary storage.");
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS applications (
      id BIGSERIAL PRIMARY KEY,
      reference VARCHAR(40) UNIQUE NOT NULL,
      full_name VARCHAR(100) NOT NULL,
      phone VARCHAR(20) NOT NULL,
      email VARCHAR(150),
      loan_type VARCHAR(30) NOT NULL,
      amount INTEGER NOT NULL,
      term INTEGER NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'Pending review',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  console.log("Database table is ready.");
}

function validateApplication(body) {
  const fullName = String(body.fullName || "").trim();
  const phone = String(body.phone || "").trim();
  const email = String(body.email || "").trim();
  const loanType = String(body.loanType || "");
  const amount = Number(body.amount);
  const term = Number(body.term);

  if (fullName.length < 2 || fullName.length > 100) {
    throw new Error("Please enter a valid full name.");
  }

  if (!/^[+0-9()\-\s]{7,20}$/.test(phone)) {
    throw new Error("Please enter a valid phone number.");
  }

  if (
    email.length > 150 ||
    (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
  ) {
    throw new Error("Please enter a valid email address.");
  }

  if (!["Personal", "Business", "Emergency", "Other"].includes(loanType)) {
    throw new Error("Please select a valid loan type.");
  }

  if (
    !Number.isInteger(amount) ||
    amount < 500000 ||
    amount > 14500000 ||
    amount % 500000 !== 0
  ) {
    throw new Error("Please select a valid loan amount.");
  }

  if (![1, 2, 3, 6, 9, 12].includes(term)) {
    throw new Error("Please select a valid repayment term.");
  }

  return { fullName, phone, email, loanType, amount, term };
}

async function sendTelegram(application, reference) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    console.warn("Telegram credentials are not configured.");
    return false;
  }

  const message = [
    "NEW LOAN APPLICATION",
    "",
    "Reference: " + reference,
    "Applicant: " + application.fullName,
    "Phone: " + application.phone,
    "Email: " + (application.email || "Not provided"),
    "Loan type: " + application.loanType,
    "Amount: UGX " + application.amount.toLocaleString("en-UG"),
    "Repayment term: " + application.term + " month(s)",
    "Status: Pending review",
    "Submitted: " + new Date().toISOString()
  ].join("\n");

  try {
    const response = await fetch(
      "https://api.telegram.org/bot" + token + "/sendMessage",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: message
        }),
        signal: AbortSignal.timeout(10000)
      }
    );

    const result = await response.json();

    if (!response.ok || result.ok !== true) {
      console.error("Telegram could not deliver the notification.");
      return false;
    }

    console.log("Telegram notification sent for " + reference);
    return true;
  } catch (error) {
    console.error("Telegram notification failed:", error.message);
    return false;
  }
}

// Health check for Render.
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    database: pool ? "configured" : "temporary storage",
    telegramConfigured: Boolean(
      process.env.TELEGRAM_BOT_TOKEN &&
      process.env.TELEGRAM_CHAT_ID
    )
  });
});

// Receive and save an application.
app.post("/api/applications", async (req, res) => {
  let application;

  try {
    application = validateApplication(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const reference = createReference();

  try {
    if (pool) {
      await pool.query(
        `INSERT INTO applications
          (reference, full_name, phone, email, loan_type, amount, term)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          reference,
          application.fullName,
          application.phone,
          application.email || null,
          application.loanType,
          application.amount,
          application.term
        ]
      );
    } else {
      temporaryApplications.set(reference, {
        reference,
        fullName: application.fullName,
        phone: application.phone,
        email: application.email,
        loanType: application.loanType,
        amount: application.amount,
        term: application.term,
        status: "Pending review",
        createdAt: new Date().toISOString()
      });
    }
  } catch (error) {
    console.error("Saving application failed:", error.message);
    return res.status(500).json({
      error: "Unable to save your application. Please try again."
    });
  }

  // Save the application before attempting Telegram delivery.
  const telegramSent = await sendTelegram(application, reference);

  return res.status(201).json({
    message: "Application received.",
    reference,
    telegramSent
  });
});

// Look up an application by reference.
app.get("/api/applications/:reference", async (req, res) => {
  const reference = String(req.params.reference || "").trim().toUpperCase();

  if (!/^APP-[A-F0-9]{8}$/.test(reference)) {
    return res.status(400).json({
      error: "Invalid application reference."
    });
  }

  try {
    let record;

    if (pool) {
      const result = await pool.query(
        `SELECT reference, loan_type, amount, term, status, created_at
         FROM applications
         WHERE reference = $1`,
        [reference]
      );

      record = result.rows[0];
    } else {
      record = temporaryApplications.get(reference);
    }

    if (!record) {
      return res.status(404).json({
        error: "Application not found."
      });
    }

    return res.json({
      reference: record.reference,
      loanType: record.loan_type || record.loanType,
      amount: Number(record.amount),
      term: Number(record.term),
      status: record.status,
      createdAt: record.created_at || record.createdAt
    });
  } catch (error) {
    console.error("Application lookup failed:", error.message);
    return res.status(500).json({
      error: "Unable to check application status."
    });
  }
});

// Serve the website from the public folder.
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Handle invalid JSON and other errors.
app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({
      error: "Invalid request data."
    });
  }

  console.error("Server error:", error.message);
  return res.status(500).json({
    error: "An unexpected server error occurred."
  });
});

initializeDatabase()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log("Server running on port " + PORT);
    });
  })
  .catch(error => {
    console.error("Database initialization failed:", error.message);
    process.exit(1);
  });
