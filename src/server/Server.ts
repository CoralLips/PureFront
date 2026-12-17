import cluster from "cluster";
import * as dotenv from "dotenv";
import { isLanMode, lanOrigins } from "./LanMode";
import { startMaster } from "./Master";
import { startWorker } from "./Worker";

// Load environment variables before we read configuration values derived from them.
dotenv.config();

// Main entry point of the application
async function main() {
  if (isLanMode() && process.env.GAME_ENV !== "dev") {
    throw new Error(
      "LAN_MODE requires GAME_ENV=dev; it uses local guest identities.",
    );
  }
  if (cluster.isPrimary && isLanMode()) {
    console.log("LAN game: friends on the same Wi-Fi can open:");
    for (const origin of lanOrigins()) console.log(`  ${origin}`);
  }
  // Check if this is the primary (master) process
  if (cluster.isPrimary) {
    console.log("Starting master process...");
    await startMaster();
  } else {
    // This is a worker process
    console.log("Starting worker process...");
    await startWorker();
  }
}

// Start the application
main().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
