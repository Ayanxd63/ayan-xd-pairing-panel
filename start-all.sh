#!/bin/sh
# AYAN XD pairing panel — start everything in one command.
#
# Starts the bot runner in the background (it spawns + supervises the
# bot, which shares this panel's sessions/ directory), then runs the
# panel itself in the foreground.
#
# Use this as the start command on hosts that only run ONE command
# (one start field, no supervisor):  bash start-all.sh
#
# Env vars are the same as for server.js / bot-runner.js (see README):
#   PORT, LOCAL_SERVER_ID, LOCAL_SERVER_NAME, UPSTREAMS_JSON,
#   BOT_DIR (default: ../AYAN_XD_MINI_BOT next to this folder),
#   BOT_RUNNER_INTERVAL_MS, BOT_GRACE_MS, LOG_LEVEL.
BOT_DIR="${BOT_DIR:-../AYAN_XD_MINI_BOT}" node bot-runner.js &
exec node server.js
