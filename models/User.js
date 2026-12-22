const mongoose = require("mongoose");
const crypto = require("crypto");
const bcrypt = require("bcrypt");

const userSchema = new mongoose.Schema(
  {
    tableId: {
      type: String,
      required: true,
    },
    name: {
      type: String,
      required: true,
      maxlength: 15,
    },
    password: {
      type: String,
      required: true,
      maxlength: 100,
    },
    availableTimes: [
      {
        type: String,
      },
    ],
  },
  { timestamps: true }
);

userSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (error) {
    next(error);
  }
});

userSchema.methods.comparePassword = async function (candidatePassword) {
  // Cloudflare로 옮긴 서버에서 참여한 사람의 비밀번호("s1$소금$해시")다. 기존 서버로 되돌려도 참여할 수 있게 읽는다.
  if (this.password.startsWith("s1$")) {
    const [, salt, hash] = this.password.split("$");
    return crypto.createHash("sha256").update(`${salt}:${candidatePassword}`).digest("hex") === hash;
  }
  return await bcrypt.compare(candidatePassword, this.password);
};

const User = mongoose.model("User", userSchema);
module.exports = User;
