// A website cannot enter this mode. The signed Mac app defines the marker on its bundled main frame.
export const nativeArcade = typeof window !== "undefined" && location.protocol === "tevm-game:" &&
  location.hostname === "local" && (window as Window & {tevmArcadeNative?:{version:string}}).tevmArcadeNative?.version === "1"
export const utilityUrl = (id:string) => nativeArcade && (id==="send" || id==="receive")
  ? "tevm-arcade://"+id : "#/apps/"+id
