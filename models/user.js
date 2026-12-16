const mongoose = require("mongoose");
const { createTokenForUser } = require("../services/authentication");
const { hashPassword, verifyPassword, isLegacyHash } = require("../services/password");

const { Schema } = mongoose;

const userSchema = new Schema(
  {
    fullName: {
      type: String,
      required: true,  // Keeping "require" as it is
    },
    email: {
      type: String,
      required: true,
      unique: true,
    },
    salt: {
      type: String,
      select: false, // 🛡️ Security: Hide by default
    },
    password: {
      type: String,
      required: true,
      minlength: 8,
      select: false, // 🛡️ Security: Hide by default
    },

    bio: {
      type: String,
      default: "",
    },
    // 💼 Professional Details

    website: {
      type: String,
      default: "",
    },

    // 🔔 Notification Preferences
    //
    // Every one of these is honoured before sending, and the unsubscribe link
    // in each email clears the matching one. utils/unsubscribe.js maps the kind
    // in a link to the field here.
    notificationPreferences: {
      emailOnComment: { type: Boolean, default: true },
      emailOnFollow: { type: Boolean, default: true },
      emailOnNewPost: { type: Boolean, default: true },
      emailOnWeeklyDigest: { type: Boolean, default: true },
      emailOnNewsletter: { type: Boolean, default: true },
    },

    // 🔓 Feature unlocks (services/unlockRules.js). Earned features are kept
    // forever; grants are features an admin switched on for this member.
    unlocks: {
      type: [{ key: { type: String, required: true }, at: { type: Date, default: Date.now }, _id: false }],
      default: undefined,
    },
    featureGrants: { type: [String], default: undefined },
    unlocksInitializedAt: { type: Date },

    // When this author was last sent a weekly digest. Also the watermark the
    // next one measures from, so a late or skipped run reports the whole gap
    // rather than silently losing a week.
    lastDigestAt: {
      type: Date,
    },



    // 🚫 Account Status (Moderation)
    status: {
      type: String,
      enum: ["active", "banned", "suspended"],
      default: "active",
    },
    // ... (lines 31-81 unchanged)
    lastProfileEdit: {
      type: Date,
    },
    profilePic: {
      type: String,
      default: "/images/default-avatar.png",
    },
    socials: {
      linkedin: { type: String, default: "" },
      twitter: { type: String, default: "" },
      github: { type: String, default: "" },
      instagram: { type: String, default: "" },
    },
    followers: [
      {
        type: Schema.Types.ObjectId,
        ref: "user",
      },
    ],
    following: [
      {
        type: Schema.Types.ObjectId,
        ref: "user",
      },
    ],
    bookmarks: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "blog"
      }
    ],

    role: {
      type: String,
      enum: ["USER", "ADMIN"],
      default: "USER",
    },
    isVerified: {
      type: Boolean,
      default: false,
    },
    verificationToken: {
      type: String,
      select: false,
    },
    verificationTokenExpires: {
      type: Date,
      select: false,
    },
    resetPasswordToken: {
      type: String,
      select: false,
    },
    resetPasswordExpires: {
      type: Date,
      select: false,
    },
    lastAiRequest: {
      type: Date, // Tracks when the user last used an AI feature
    },
    readingHistory: [{
      blogId: { type: Schema.Types.ObjectId, ref: 'blog' },
      viewedAt: { type: Date, default: Date.now }
    }]
  },
  { timestamps: true }
);

// ✅ Hash password before saving user
userSchema.pre("save", async function () {
  // Allow skipping hash (useful when moving from pendingUser which is already hashed)
  if (this._skipHash) return;

  if (!this.isModified("password")) return;

  const { salt, hash } = await hashPassword(this.password);
  this.salt = salt;
  this.password = hash;
});

// ✅ Function to validate password and generate token
userSchema.statics.matchPasswordAndGenerateToken = async function (email, password) {
  // 🔐 Explicitly select password and salt because they are hidden by default
  const user = await this.findOne({ email }).select("+password +salt");

  if (!user) {
    throw new Error("User not found");
  }

  // Constant-time comparison happens inside verifyPassword.
  const ok = await verifyPassword(password, user.password, user.salt);
  if (!ok) {
    throw new Error("Incorrect password");
  }

  // 🔁 Transparent migration: an account still on the old single-round HMAC hash
  // gets upgraded to scrypt now that we have the plaintext in hand. Done after
  // the password is confirmed, and failures here must not block the login.
  if (isLegacyHash(user.password)) {
    try {
      const { salt, hash } = await hashPassword(password);
      await this.updateOne({ _id: user._id }, { $set: { password: hash, salt } });
    } catch (_) {
      // Keep the legacy hash; the next successful login will try again.
    }
  }

  return createTokenForUser(user);
};


// Prevents overwriting the model if already compiled
// ⚡ Keep services/userCache.js honest: any write to a user drops the cached
// copy the auth middleware serves. A write that names one user by _id drops just
// that one; anything broader (updateMany, a filter on email...) drops them all.
{
  const userCache = require("../services/userCache");
  const idFromFilter = (filter) => {
    const id = filter && filter._id;
    if (!id) return null;
    if (typeof id === "object" && !(id instanceof mongoose.Types.ObjectId) && !id._bsontype) return null; // {$in: ...}
    return id;
  };
  const dropForQuery = function () {
    const id = idFromFilter(this.getFilter());
    if (id) userCache.drop(id);
    else userCache.clear();
  };
  const queryWrites = [
    "updateOne", "updateMany", "findOneAndUpdate", "findOneAndDelete", "findOneAndReplace",
    "deleteOne", "deleteMany", "replaceOne",
  ];
  // Before and after: before, so a read that starts during the write is not
  // stored (the generation moves on); after, so nothing older survives it.
  userSchema.pre(queryWrites, { document: false, query: true }, dropForQuery);
  userSchema.post(queryWrites, { document: false, query: true }, dropForQuery);
  const dropForDoc = function () { userCache.drop(this._id); };
  userSchema.pre("save", dropForDoc);
  userSchema.post("save", dropForDoc);
  userSchema.post("deleteOne", { document: true, query: false }, dropForDoc);
  userSchema.pre("insertMany", function () { userCache.clear(); });
  userSchema.pre("bulkWrite", function () { userCache.clear(); });
}

const User = mongoose.models.user || mongoose.model("user", userSchema);

module.exports = User;