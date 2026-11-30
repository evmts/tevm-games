// A release record is changed only after downloading the public archive and checking its digest.
// The release URL is assembled from the repository and fixed filename, never taken from a request.
import release from "../generated/native-release.json" with { type: "json" }
export const nativeDownload = "/downloads/Tevm-Arcade-macOS-arm64.zip"
export function nativeReleaseResponse(path:string,method:string):Response | undefined {
  if(path!=="/api/native-release" && path!==nativeDownload) return
  if(method!=="GET" && method!=="HEAD") return new Response(null,{status:405,headers:{allow:"GET, HEAD"}})
  const available=/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(release.tag) && /^[a-f0-9]{64}$/.test(release.sha256) && release.bytes>0
  if(path===nativeDownload) {
    if(!available) return new Response(null,{status:404,headers:{"cache-control":"no-store"}})
    return Response.redirect("https://github.com/evmts/tevm-games/releases/download/"+release.tag+nativeDownload.slice(nativeDownload.lastIndexOf("/")),302)
  }
  const info=available
    ? {available:true,url:nativeDownload,version:release.tag.slice(1),bytes:release.bytes,sha256:release.sha256,platform:"macOS arm64",notarized:release.notarized}
    : {available:false}
  return new Response(method==="HEAD"?null:JSON.stringify(info),{headers:{"cache-control":"no-cache","content-type":"application/json"}})
}
