import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/tools.ts';

export function testClient(name: string, withPage: Parameters<typeof createServer>[0]) {
  const client = new Client({ name, version: '1' });

  async function connect() {
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await createServer(withPage).connect(remote);
    await client.connect(local);
  }

  async function callTool(name: string, args?: Record<string, unknown>) {
    const result = await client.callTool(args ? { name, arguments: args } : { name });
    assert.ok(!('toolResult' in result));
    const first = result.content[0];
    assert.equal(first.type, 'text');
    return { text: first.text, content: result.content, isError: result.isError };
  }

  return { client, connect, callTool };
}
