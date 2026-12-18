#!/usr/bin/env node
import { createStdioMcpBridge } from "./stdio-bridge.js";

createStdioMcpBridge({
  cwd: process.cwd(),
  input: process.stdin,
  output: process.stdout,
});
