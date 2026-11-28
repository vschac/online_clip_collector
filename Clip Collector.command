#!/bin/zsh -l
# Double-click in Finder to start Clip Collector (opens the dashboard in your browser).
cd "$(dirname "$0")" && exec node server.js
