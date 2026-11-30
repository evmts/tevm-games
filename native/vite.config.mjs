import {defineConfig} from "vite"
import {fileURLToPath} from "node:url"
export default defineConfig({
 publicDir:false,
 build:{license:{fileName:"wallet-licenses.md"},target:"es2022",outDir:"native/.build/js",emptyOutDir:true,minify:true,lib:{
 entry:fileURLToPath(new URL("./wallet.mjs",import.meta.url)),formats:["iife"],name:"TevmWallet",fileName:()=>"wallet.js"}},
 define:{"process.env.NODE_ENV":JSON.stringify("production")}
})
