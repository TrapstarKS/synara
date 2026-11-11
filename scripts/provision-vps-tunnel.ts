import { resolve } from "node:path";
import { provisionVpsTunnel } from "./lib/vps-tunnel-binary.ts";

const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1];
const destination = args.includes("--destination") ? option("--destination") : undefined;
if (!destination) throw new Error("--destination is required");
const platform = args.includes("--platform") ? option("--platform") : process.platform;
const arch = args.includes("--arch") ? option("--arch") : process.arch;
if (!platform || !arch) throw new Error("--platform and --arch need values");
const binary = await provisionVpsTunnel(resolve(destination), platform, arch);
console.log(`Verified VPS tunnel binary staged at ${binary}`);
