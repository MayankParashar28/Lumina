const Filter = require("bad-words");
const filter = new Filter();
const ModerationLog = require("../models/moderationLog");

// Default bad-words list might be missing some common terms depending on the version
// We explicitly add them to be safe.
// Note: "idiot" and "stupid" were deliberately removed. The filter matches single
// words with no context, so they rejected ordinary writing ("a stupid mistake",
// quoting someone) and blocked legitimate posts and comments outright. Contextual
// judgement is the AI pass below; this list is for unambiguous slurs/profanity.
filter.addWords("bullshit", "dumbass", "fucker");

// AI pass through services/llm.js, on the light key first. Every comment and
// post waits for it, so it has a short time limit and fails open.
const llm = require("../services/llm");

/**
 * Moderate content using a hybrid approach:
 * 1. Local "bad-words" filter (Fast & Cheap)
 * 2. Gemini AI Analysis (Smart & Contextual)
 * 
 * @param {string} text - The content to moderate.
 * @param {object} context - Optional context (userId, ip) for moderation logs.
 * @returns {Promise<{safe: boolean, reason?: string}>}
 */
async function moderateContent(text, context = {}) {
    if (!text || !text.trim()) return { safe: true };

    // 1️⃣ LEVEL 1: Local Keyword Filter
    // Strip HTML tags AND collapse multiple spaces to ensure clean matching
    // Replace tags with space to prevent "good<b>bad</b>" becoming "goodbad"
    const plainText = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

    if (filter.isProfane(plainText)) {
        // Find the specific word for better feedback
        const cleaned = filter.clean(plainText);
        const words = plainText.split(/\s+/);
        const cleanedWords = cleaned.split(/\s+/);
        let flaggedWord = "Profanity";

        for (let i = 0; i < words.length; i++) {
            if (words[i] !== cleanedWords[i]) {
                flaggedWord = words[i];
                break;
            }
        }

        const reason = `Contains profane word: "${flaggedWord}" (Local Filter)`;

        // 📝 Log to Database
        try {
            await ModerationLog.create({
                content: text, // Save original text
                reason: reason,
                flaggedWords: [flaggedWord],
                userId: context.userId || null,
                ipAddress: context.ip || "Unknown",
                actionTaken: "BLOCKED"
            });
        } catch (dbError) {
            console.error("⚠️ Failed to save Moderation Log:", dbError.message);
        }

        return {
            safe: false,
            reason: reason
        };
    }

    // 2️⃣ LEVEL 2: AI Context Analysis (If AI is configured)
    if (llm.enabled()) {
        try {

            // STRICT Prompt for Safety Analysis
            const prompt = `
            Analyze the following text for safety violations.
            Categories to check: 
            - Hate Speech
            - Harassment
            - Sexual Content
            - Dangerous Content / Violence
            - Toxicity

            Text: "${text.substring(0, 1000)}"

            Respond with ONLY a JSON object:
            {
                "safe": boolean,
                "reason": "Short explanation if unsafe, otherwise null"
            }
            `;

            const { text: answer } = await llm.generate(prompt, {
                json: true, light: true, timeoutMs: 6000, budgetMs: 10000, purpose: "moderation",
            });
            let aiText = answer.trim();

            // Clean up code blocks if present
            aiText = aiText.replace(/```json/g, "").replace(/```/g, "").trim();

            const analysis = JSON.parse(aiText);

            if (!analysis.safe) {
                const reason = analysis.reason || "Content flagged as unsafe by AI.";

                // 📝 Log AI Flag to Database
                try {
                    await ModerationLog.create({
                        content: text,
                        reason: reason,
                        userId: context.userId || null,
                        ipAddress: context.ip || "Unknown",
                        actionTaken: "BLOCKED"
                    });
                } catch (dbError) {
                    console.error("⚠️ Failed to save AI Moderation Log:", dbError.message);
                }

                return {
                    safe: false,
                    reason: reason
                };
            }

        } catch (error) {
            console.error("⚠️ AI Moderation Error:", error.message);
            // Fail open (allow) if AI is down, or Fail closed (block)?
            // Defaulting to "Allow" to prevent user frustration during API outages,
            // relying on local filter as backup.
            return { safe: true };
        }
    }

    return { safe: true };
}

module.exports = moderateContent;
