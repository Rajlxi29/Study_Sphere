import mongoose from "mongoose";
import bcrypt from "bcryptjs";

export const DEFAULT_BADGES = [
    { id: "first-roadmap", name: "Pathfinder", description: "Generated your first roadmap", icon: "🗺️", earned: false },
    { id: "topic-explorer", name: "Topic Explorer", description: "Completed 5 learning topics", icon: "📚", earned: false },
    { id: "quiz-starter", name: "Quiz Challenger", description: "Completed your first quiz", icon: "🧠", earned: false },
    { id: "quiz-master", name: "Quiz Master", description: "Scored 80% or higher on a quiz", icon: "🏆", earned: false },
    { id: "streak-3", name: "3-Day Streak", description: "Learned 3 days in a row", icon: "🔥", earned: false },
    { id: "streak-7", name: "7-Day Streak", description: "Learned 7 days in a row", icon: "⚡", earned: false },
];

const userSchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    password: {
        type: String,
        required: function () {
            return !this.googleId;
        },
    },
    googleId: { type: String, default: null },
    avatar: { type: String, default: null },
    authProvider: { type: String, enum: ["local", "google"], default: "local" },
    isAdmin: { type: Boolean, default: false },
    role: { type: String, default: "" },
    interests: { type: [String], default: [] },
    streak: { type: Number, default: 0 },
    lastActiveDate: { type: String, default: null },
    totalTopicsCompleted: { type: Number, default: 0 },
    totalQuizzesTaken: { type: Number, default: 0 },
    averageQuizScore: { type: Number, default: 0 },
    badges: { type: Array, default: () => DEFAULT_BADGES.map((b) => ({ ...b })) },
}, { timestamps: true });

userSchema.pre("save", async function () {
    if (!this.password || !this.isModified("password")) return;

    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.comparePassword = async function (enteredPassword) {
    if (!this.password) return false;
    return await bcrypt.compare(enteredPassword, this.password);
};

const User = mongoose.model("User", userSchema);
export default User;