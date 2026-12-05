import { readFileSync } from "node:fs";
import { validateYoutubeUrl } from "D:/Accion-Project/integration/team4c/lib/validation";
const urls: string[] = JSON.parse(readFileSync(process.argv[2], "utf8"));
console.log(JSON.stringify(urls.map((u) => ({ url: u, ...validateYoutubeUrl(u) }))));
