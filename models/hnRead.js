// 📰 HN Reads: blog posts that Hacker News readers discussed and recommended.
//
// One document per article (not per HN submission). Lumina only links out to
// the original: it stores the title, address, HN numbers and a short card that
// Gemini writes from the HN discussion, never the article itself.
//
// Life of a read:
//   pending  -> found (seed file or the daily HN check), waiting for Gemini
//   working  -> a sweep has claimed it (claims older than 10 min are retried)
//   ready    -> labelled and worth reading: shown on /reads
//   skipped  -> labelled, but news, a launch or an announcement: never shown
//   failed   -> Gemini gave up three times
const mongoose = require("mongoose");

const TOPICS = [
  "Programming", "AI", "Security & Privacy", "Startups & Business", "Career & Life",
  "Science", "Hardware", "Design", "Society & Policy", "Culture",
];
const VERDICTS = ["recommended", "mixed", "argued over", "criticised"];
const KINDS = [
  "personal essay", "technical deep dive", "tutorial", "interactive or visual",
  "company announcement", "product launch", "news report", "other",
];

const quoteSchema = new mongoose.Schema(
  { text: String, author: String, commentId: String },
  { _id: false }
);

const hnReadSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    // Lower-cased host + path + query without tracking parameters, so the same
    // article posted with and without "www." or "?utm_source" is one read.
    urlKey: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    site: { type: String, default: "" },

    // The HN thread with the most comments: where "HN discussion" links to.
    hnId: { type: String, required: true },
    points: { type: Number, default: 0 },
    comments: { type: Number, default: 0 },
    // In how many different years it was posted to HN: the "evergreen" signal.
    yearsShared: { type: Number, default: 1 },
    firstPostedAt: { type: Date },
    source: { type: String, enum: ["seed", "daily"], default: "daily" },

    status: { type: String, enum: ["pending", "working", "ready", "skipped", "failed"], default: "pending" },
    attempts: { type: Number, default: 0 },
    claimedAt: { type: Date },
    lastError: { type: String },

    kind: { type: String, enum: KINDS },
    topic: { type: String, enum: TOPICS },
    summary: { type: String, default: "" },
    whyRead: { type: String, default: "" },
    verdict: { type: String, enum: VERDICTS },
    labels: {
      recommend: { type: Number, default: 0 },
      praise: { type: Number, default: 0 },
      neutral: { type: Number, default: 0 },
      criticism: { type: Number, default: 0 },
      joke: { type: Number, default: 0 },
    },
    quotes: { type: [quoteSchema], default: [] },
    model: { type: String },
    labelledAt: { type: Date },
  },
  { timestamps: true }
);

// The page: ready reads by topic, most-discussed or newest first.
hnReadSchema.index({ status: 1, topic: 1, comments: -1 });
hnReadSchema.index({ status: 1, yearsShared: -1, comments: -1 });
hnReadSchema.index({ status: 1, firstPostedAt: -1 });
// The sweep: oldest pending first.
hnReadSchema.index({ status: 1, createdAt: 1 });

const HnRead = mongoose.model("HnRead", hnReadSchema);
HnRead.TOPICS = TOPICS;
HnRead.VERDICTS = VERDICTS;
HnRead.KINDS = KINDS;

module.exports = HnRead;
