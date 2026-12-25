const {
    handleVoiceStateUpdate
} = require(
    "../games/voiceconnect/voiceManager"
);
const voiceTracker = require("../services/voiceTracker");

module.exports = {

    name: "voiceStateUpdate",

    async execute(
        oldState,
        newState,
        client
    ) {
        try {
            voiceTracker.handleVoiceStateUpdate(oldState, newState);
        } catch (err) {
            console.error("⚠️ Lỗi Voice Tracker:", err.message || err);
        }

        return handleVoiceStateUpdate(
            oldState,
            newState,
            client
        );
    }
};
