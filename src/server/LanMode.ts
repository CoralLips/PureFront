import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
export function isLanMode(): boolean {
  return process.env.LAN_MODE === "1";
}
/** Multiple adapters are shown explicitly so the host can select their Wi-Fi. */
export function lanOrigins(
  port = 9000,
  interfaces: Record<
    string,
    NetworkInterfaceInfo[] | undefined
  > = networkInterfaces(),
): string[] {
  const addresses = Object.values(interfaces).flatMap((entries) =>
    (entries ?? [])
      .filter(
        (entry) =>
          entry.family === "IPv4" &&
          !entry.internal &&
          !entry.address.startsWith("169.254."),
      )
      .map((entry) => entry.address),
  );
  return [...new Set(addresses)].map((address) => `http://${address}:${port}`);
}
