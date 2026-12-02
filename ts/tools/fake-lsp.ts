/** 测试用的假 LSP 服务端：按 Content-Length 读写 JSON-RPC，返回固定结果。 */
type Dict = Record<string, unknown>;

const out = (payload: Dict): void => {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  process.stdout.write(Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body,
  ]));
};

const send = (id: unknown, result: unknown): void => {
  out({ jsonrpc: "2.0", id, result });
};

const notify = (method: string, params: unknown): void => {
  out({ jsonrpc: "2.0", method, params });
};

const fileUris = new Set<string>();

function handle(msg: Dict): void {
  const method = String(msg["method"] ?? "");
  const id = msg["id"];
  const params = (msg["params"] as Dict | undefined) ?? {};
  if (method === "initialize") {
    send(id, { capabilities: { textDocumentSync: 1 } });
    return;
  }
  if (method === "textDocument/didOpen") {
    const td = (params["textDocument"] as Dict | undefined) ?? {};
    const uri = String(td["uri"] ?? "");
    fileUris.add(uri);
    notify("textDocument/publishDiagnostics", {
      uri, version: 1,
      diagnostics: [
        {
          severity: 1, code: "reportMissingImports", message: "noise",
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
        {
          severity: 1, code: "E001", message: "bad thing\nsecond line",
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } },
        },
        {
          severity: 3, code: "I003", message: "info only",
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } },
        },
        {
          severity: 2, code: "W002", message: "warn thing",
          range: { start: { line: 2, character: 1 }, end: { line: 2, character: 3 } },
        },
      ],
    });
    return;
  }
  if (method === "textDocument/didChange") return;
  if (id === undefined || id === null) return;

  const uri = String(((params["textDocument"] as Dict | undefined) ?? {})["uri"] ?? "");
  if (method === "textDocument/documentSymbol") {
    send(id, [
      {
        name: "Foo", detail: "class", range: { start: { line: 0, character: 0 } },
        children: [{ name: "bar", detail: "def", range: { start: { line: 1, character: 2 } } }],
      },
    ]);
    return;
  }
  if (method === "textDocument/definition") {
    send(id, [{ uri, range: { start: { line: 4, character: 3 } } }]);
    return;
  }
  if (method === "textDocument/references") {
    send(id, [
      { uri, range: { start: { line: 1, character: 0 } } },
      { uri, range: { start: { line: 2, character: 0 } } },
    ]);
    return;
  }
  if (method === "textDocument/implementation") {
    send(id, []);
    return;
  }
  if (method === "textDocument/hover") {
    send(id, { contents: { kind: "markdown", value: "def foo() -> int" } });
    return;
  }
  if (method === "textDocument/rename") {
    send(id, {
      changes: {
        [uri]: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
          newText: "baz",
        }],
      },
    });
    return;
  }
  send(id, null);
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx < 0) break;
    const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString("ascii"));
    const n = m ? Number(m[1]) : 0;
    if (!n || buf.length < idx + 4 + n) break;
    const body = buf.subarray(idx + 4, idx + 4 + n);
    buf = buf.subarray(idx + 4 + n);
    try {
      handle(JSON.parse(body.toString("utf8")) as Dict);
    } catch {
      /* ignore */
    }
  }
});
process.stdin.on("end", () => process.exit(0));
