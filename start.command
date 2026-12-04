#!/bin/bash
# Double-click this file in Finder to start the online clip collector.
cd "$(dirname "$0")" || exit 1
exec node server.js
