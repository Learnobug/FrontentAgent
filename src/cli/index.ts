#!/usr/bin/env node

import { startDevServer } from "../server/index.js";

const command = process.argv[2];

if (command === "dev") {
    startDevServer();
}