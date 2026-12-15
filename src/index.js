import express         from "express";
import * as dotenv     from "dotenv";
import cors            from "cors";
import fs              from "fs";
import path            from "path";
import { createServer } from "http";
import { Server }       from "socket.io";

// Routes
import emailRoutes       from "./routes/email_routes.js";
import fileRoutes        from "./routes/file_routes.js";
import monitorRoutes     from "./routes/monitor_routes.js";
import receiptRoutes     from "./routes/receipt_routes.js";
import { backfillLegacySentReceipts } from "./routes/sent_receipt_routes.js";
import reportRoutes      from "./routes/report_routes.js";
import applicationRoutes from "./routes/application_routes.js";
import panelRoutes, { backfillSubmittedEvaluations } from "./routes/panel_routes.js";
import invoiceRoutes     from "./routes/invoice_routes.js";
import myInvoiceRoutes   from "./routes/my_invoice_routes.js";
import verifyRoutes      from "./routes/verify_routes.js";

import { PaymentTransaction, normaliseStatus, onConfirmedPaymentUpdate, backfillPreviouslyVerifiedResubmissions } from "./controllers/receipt-controller.js";
import { scheduleDraftCleanup } from "./utils/draft-cleanup.js";

// Workers
import "./workers/email_workers.js";
import "./workers/file_worker.js";
import "./workers/file_process_worker.js";
import "./workers/file_monitor_worker.js";
import "./workers/receipt_worker.js";
import "./workers/report_worker.js";
import "./workers/application_worker.js";
import "./workers/invoice_worker.js";
import "./workers/sponsor_notification_worker.js";
// Was never imported, so no worker process was ever consuming
// paymentReceiptQueue jobs — anything enqueued to it just sat there.
import "./workers/payment_receipt_worker.js";
// Applicant-facing lifecycle emails: submission received, sent back
// for updates, and approved (see routes/application_routes.js).
import "./workers/application_status_email_worker.js";

dotenv.config();

const app  = express();
const PORT = 8854;

// Absolute path to the uploads directory
const UPLOADS_DIR = path.resolve("/home/user1/uploads");

// Trust proxy (nginx terminates TLS)
app.set("trust proxy", true);

// ── CORS ──────────────────────────────────────────────────────────
const allowedOrigins = [
  "http://localhost:3000",
  "https://registration.erb.go.ug",
  "https://data.erb.go.ug",
  "https://erb.go.ug"
];

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "x-watcher-secret", "x-user-role", "x-user-email", "x-applicant-id"],
};

app.use(cors(corsOptions));
app.options("/{*path}", cors(corsOptions));

// ── Body parsers ──────────────────────────────────────────────────
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// ── HTTPS redirect — x-forwarded-proto only, never req.protocol ──
app.use((req, res, next) => {
  if (req.headers["x-forwarded-proto"] === "http") {
    return res.redirect(301, `https://${req.headers.host}${req.url}`);
  }
  next();
});

// ── Health ────────────────────────────────────────────────────────
app.get("/api/erb/health", (_req, res) => {
  res.status(200).json({
    status:    "ok",
    service:   "erb-helper",
    timestamp: new Date().toISOString(),
  });
});


app.get("/api/erb/uploads/:filename", (req, res) => {
  const { filename } = req.params;

  // Guard against path traversal attacks
  if (!filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    return res.status(400).json({ message: "Invalid filename" });
  }

  const filePath = path.join(UPLOADS_DIR, filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ message: "File not found" });
  }

  const ext   = path.extname(filename).toLowerCase();
  const isPdf = ext === ".pdf";

  // inline → browser renders in tab; attachment → download prompt
  res.setHeader(
    "Content-Disposition",
    isPdf
      ? `inline; filename="${filename}"`
      : `attachment; filename="${filename}"`
  );

  res.sendFile(filePath, (err) => {
    if (err) {
      console.error("[uploads] sendFile error:", err.message);
      if (!res.headersSent) {
        res.status(500).json({ message: "Failed to serve file" });
      }
    }
  });
});

// ── Routes ────────────────────────────────────────────────────────
app.use("/api/erb/email",       emailRoutes);
app.use("/api/erb/file",        fileRoutes);
app.use("/api/erb/monitor",     monitorRoutes);
app.use("/api/erb/receipt",     receiptRoutes);
app.use("/api/erb/report",      reportRoutes);
app.use("/api/erb/application", applicationRoutes);
// Must stay above the staff invoice router, whose /:id would swallow /mine.
app.use("/api/erb/invoice/mine", myInvoiceRoutes);
app.use("/api/erb/invoice",     invoiceRoutes);
app.use("/api/erb/panel",       panelRoutes);
// Licence QR verification: staff mint codes, the public scans them.
app.use("/api/erb/verify",      verifyRoutes);

// ── Bull Board queue dashboard (optional) ─────────────────────────
// Loaded dynamically so the API still starts if the @bull-board
// packages aren't installed yet. Must be mounted before the 404 fallback.
try {
  const { default: mountBullBoard } = await import("./bullBoard.js");
  mountBullBoard(app);
} catch (err) {
  console.warn("[bull-board] not mounted:", err.message);
}

// ── Payment-update webhook (called by VM1 payment watcher) ───────
const WATCHER_SECRET = 'bnNlbmdpeXVudmE6a2luZ0AjMjAyME5TRQ==';


app.post("/api/erb/receipt/payment-update", async (req, res) => {
  const secret = req.headers["x-watcher-secret"];

  if (!WATCHER_SECRET || secret !== WATCHER_SECRET) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const { request_id, status, amount, notes } = req.body;

  if (!request_id || !status) {
    return res.status(400).json({ message: "request_id and status are required" });
  }

  // ACK immediately so VM1 watcher does not block
  res.status(200).json({ received: true });

  // Normalise the incoming status to the table's canonical states
  const dbStatus = normaliseStatus(status);

  try {
    const [affected] = await PaymentTransaction.update(
      {
        status: dbStatus,
        ...(amount != null ? { amount } : {}),
        // Marks "the gateway itself confirmed this payment" (shown to Accounts
        // as evidence while they review it; it does not skip their review).
        ...(dbStatus === "SUCCESS" ? { gateway_confirmed_at: new Date() } : {}),
      },
      { where: { transaction_ref: String(request_id) } }
    );

    if (affected === 0) {
      console.warn(`[payment-update] no row matched transaction_ref=${request_id}`);
    } else {
      console.log(`[payment-update] DB updated ${request_id} → ${dbStatus} (${affected} row)`);

      if (dbStatus === "SUCCESS") {
        // Gateway-confirmed success is only RECORDED (and a registration fee
        // marked paid). No receipt is sent and no application moves on: every
        // payment — application, registration, renewal — waits for Accounts
        // to approve it, and that approval sends the receipt. See
        // onConfirmedPaymentUpdate.
        const record = await PaymentTransaction.findOne({ where: { transaction_ref: String(request_id) } });
        onConfirmedPaymentUpdate(record).catch(err =>
          console.error(`[payment-update] confirmed-payment pipeline failed for ${request_id}:`, err.message)
        );
      }
    }
  } catch (err) {
    // Don't fail the request — we've already ACKed. Just log it.
    console.error(`[payment-update] DB update failed for ${request_id}:`, err.message);
  }

  // Push to the browser that joined room payment:{request_id}
  io.to(`payment:${request_id}`).emit("payment:update", {
    transactionRef: request_id,
    status:         status.toLowerCase(),
    amount,
    notes: notes || null,
  });

  console.log(`[payment-update] ${request_id} → ${status}`);
});

// ── 404 fallback ──────────────────────────────────────────────────
app.use((_, res) => {
  res.status(404).json({ error: "Endpoint not found" });
});

// ── HTTP server + Socket.io ───────────────────────────────────────
const httpServer = createServer(app);

export const io = new Server(httpServer, {
  cors: {
    origin:      allowedOrigins,
    credentials: true,
  },
});

io.on("connection", (socket) => {
  // Frontend emits: socket.emit('watch:payment', { transactionRef: txRef })
  socket.on("watch:payment", ({ transactionRef }) => {
    if (!transactionRef) return;
    socket.join(`payment:${transactionRef}`);
    console.log(`[socket] watching payment:${transactionRef}`);
  });

  socket.on("disconnect", () => {
    console.log("[socket] client disconnected");
  });
});

// ── Start ─────────────────────────────────────────────────────────
httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on port ${PORT}`);

  setTimeout(() => {
    // Resubmissions (sent back by the Board after Accounts verified the fee)
    // that are still waiting in Payment review → Board review.
    backfillPreviouslyVerifiedResubmissions().catch(err =>
      console.error("[auto-verify] previously-verified backfill failed:", err.message)
    );
    // Panel evaluations submitted before automatic forwarding existed (or whose
    // move failed part-way) that are still sitting in Panel review → Board review.
    backfillSubmittedEvaluations().catch(err =>
      console.error("[panel] submitted-evaluation backfill failed:", err.message)
    );
    // Receipts emailed before their send status was recorded → mark SENT so
    // engineers can see them on "My Receipts" / "Your Payment Receipts".
    backfillLegacySentReceipts().catch(err =>
      console.error("[sent-receipts] backfill failed:", err.message)
    );
  }, 10000);

  // Inactive drafts: warn at 10 days idle, soft-delete at 14 (15+ days
  // idle → immediately). First run ~30s after startup, then every 6 hours.
  scheduleDraftCleanup();
});
