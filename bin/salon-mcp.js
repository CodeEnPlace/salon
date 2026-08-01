#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createClient } from "../src/client.js";
import { createMcpServer } from "../src/mcp.js";

const client = createClient({
	url: process.env.SALON_URL ?? "http://127.0.0.1:3000",
	password: process.env.SALON_PASSWORD ?? "",
});

// No poll clamp here: a local stdio client has no 300s ceiling to lose against.
await createMcpServer({ client }).connect(new StdioServerTransport());
