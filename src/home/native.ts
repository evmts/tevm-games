// A website cannot enter this mode. The signed Mac app defines the marker on its bundled main frame.
export const nativeArcade = typeof window !== "undefined" && location.protocol === "tevm-game:" &&
  location.hostname === "local" && (window as Window & {tevmArcadeNative?:{version:string}}).tevmArcadeNative?.version === "1"
export const utilityUrl = (id:string) => nativeArcade && (id==="send" || id==="receive")
  ? "tevm-arcade://"+id : "#/apps/"+id

/** Build only the operations understood by the native confirmation window. */
export function nativeIntent(id:string, fields:Readonly<Record<string,string>>):string {
  const address=(value:string|undefined)=>typeof value==="string" && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0{40}$/.test(value)
  const amount=fields.amount??""
  const decimals=id==="send" && fields.asset==="usdc" ? 6 : 18
  const positive=amount.length<=80 && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(amount) &&
    /[1-9]/.test(amount) && (amount.split(".")[1]?.length??0)<=decimals
  if(id==="receive") return "tevm-arcade://receive"
  if(id==="send") {
    if(!fields.to && !amount) return "tevm-arcade://send"
    if(!address(fields.to) || !positive || !["eth","usdc"].includes(fields.asset)) return ""
    return "tevm-arcade://transfer?"+new URLSearchParams({asset:fields.asset.toUpperCase(),recipient:fields.to,amount})
  }
  if(id==="wrap" || id==="unwrap") return positive ? "tevm-arcade://"+id+"?amount="+amount : ""
  if(id==="revoke" && address(fields.token) && address(fields.spender)) {
    return "tevm-arcade://revoke?"+new URLSearchParams({token:fields.token,spender:fields.spender})
  }
  return ""
}
