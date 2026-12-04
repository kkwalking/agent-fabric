import { createRemoteRelay } from "./relay.js";

const publicOrigin = process.env.FABRIC_RELAY_ORIGIN ?? "";
const hostKeySha256 = process.env.FABRIC_RELAY_HOST_KEY_SHA256 ?? "";
const bind = process.env.FABRIC_RELAY_BIND ?? "127.0.0.1";
const port = Number(process.env.FABRIC_RELAY_PORT ?? "8787");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid FABRIC_RELAY_PORT");
if (publicOrigin.startsWith("http:") && !["127.0.0.1", "::1"].includes(bind)) {
  throw new Error("A plain HTTP relay must bind to loopback.");
}
const { server, disconnectHost } = createRemoteRelay({ publicOrigin, hostKeySha256 });
server.listen(port, bind, () => console.log(`[fabric-relay] Listening on ${bind}:${port}; console origin: ${publicOrigin}`));
const stop = () => {
  disconnectHost();
  server.close();
  server.closeAllConnections();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
