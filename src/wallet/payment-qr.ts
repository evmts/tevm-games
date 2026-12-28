// Local byte-mode QR encoding for EIP-681 requests. Versions 4-L, 8-L and 9-L cover Base address
// and token payment URIs. Rendering includes the four-module scanning margin on every side.
const layouts = [
  {version:4,centers:[6,26],blocks:1,data:80,parity:20},
  {version:8,centers:[6,24,42],blocks:2,data:97,parity:24},
  {version:9,centers:[6,26,46],blocks:2,data:116,parity:30}
]
function multiply(a:number,b:number) {
  let result=0
  for(let bit=7;bit>=0;bit--){
    result=(result<<1)^((result>>>7)*0x11d)
    if((b>>>bit)&1) result^=a
  }
  return result
}
function parity(block:number[],length:number) {
  const divisor=Array<number>(length).fill(0)
  divisor[length-1]=1
  let root=1
  for(let i=0;i<length;i++) {
    for(let j=0;j<length;j++) divisor[j]=multiply(divisor[j],root)^(divisor[j+1]??0)
    root=multiply(root,2)
  }
  const words=Array<number>(length).fill(0)
  for(const value of block){
    const lead=value^words.shift()!
    words.push(0)
    for(let j=0;j<length;j++) words[j]^=multiply(divisor[j],lead)
  }
  return words
}
function bits(value:number,count:number) {
  return Array.from({length:count},(_,i)=>(value>>>(count-i-1))&1)
}
export function paymentMatrix(uri:string):boolean[][] {
  const input=new TextEncoder().encode(uri)
  const layout=layouts.find(v=>input.length<=v.blocks*v.data-2)
  if(!layout) throw new Error("Payment request is too long for a QR code.")
  const {version,centers,blocks,data}=layout
  const stream=[...bits(4,4),...bits(input.length,8)]
  for(const byte of input) stream.push(...bits(byte,8))
  stream.push(0,0,0,0)
  const words:number[]=[]
  for(let i=0;i<stream.length;i+=8) words.push(stream.slice(i,i+8).reduce((v,b)=>2*v+b,0))
  let pad=0
  while(words.length<blocks*data) words.push(pad++%2===0?0xec:0x11)
  const payloads=Array.from({length:blocks},(_,i)=>words.slice(i*data,(i+1)*data))
  const checks=payloads.map(block=>parity(block,layout.parity))
  const encoded:number[]=[]
  for(const parts of [payloads,checks])
    for(let i=0;i<parts[0].length;i++)
      for(const block of parts) encoded.push(...bits(block[i],8))
  const size=version*4+17
  const matrix=Array.from({length:size},()=>Array<boolean>(size).fill(false))
  const fixed=matrix.map(row=>row.slice())
  function set(x:number,y:number,dark:boolean) {
    if(x<0||y<0||x>=size||y>=size) return
    fixed[y][x]=true
    matrix[y][x]=dark
  }
  for(let i=0;i<size;i++) { set(6,i,i%2===0);set(i,6,i%2===0) }
  for(const [x,y] of [[3,3],[3,size-4],[size-4,3]])
    for(let dy=-4;dy<=4;dy++) for(let dx=-4;dx<=4;dx++){
      const d=Math.max(Math.abs(dx),Math.abs(dy));set(x+dx,y+dy,d!==2&&d!==4)
    }
  for(const y of centers) for(const x of centers){
    if((x===6&&(y===6||y===size-7))||(x===size-7&&y===6)) continue
    for(let dy=-2;dy<=2;dy++) for(let dx=-2;dx<=2;dx++)
      set(x+dx,y+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1)
  }
  // BCH format bits for correction level L and mask 0, masked per ISO/IEC 18004.
  const format=(i:number)=>!!((0x77c4>>>i)&1)
  for(let i=0;i<6;i++) set(8,i,format(i))
  set(8,7,format(6));set(8,8,format(7));set(7,8,format(8))
  for(let i=9;i<15;i++) set(14-i,8,format(i))
  for(let i=0;i<8;i++) set(size-1-i,8,format(i))
  for(let i=8;i<15;i++) set(8,size-15+i,format(i))
  set(8,size-8,true)
  if(version>=7){
    let rem=version
    for(let i=0;i<12;i++) rem=(rem<<1)^((rem>>>11)*0x1f25)
    const fields=(version<<12)|rem
    for(let i=0;i<18;i++){
      const a=size-11+i%3,b=Math.floor(i/3),v=!!((fields>>>i)&1)
      set(a,b,v);set(b,a,v)
    }
  }
  let cursor=0
  for(let right=size-1;right>0;right-=2) {
    if(right===6) right=5
    for(let row=0;row<size;row++){
      const y=((right+1)&2)===0?size-1-row:row
      for(let i=0;i<2;i++){
        const x=right-i
        if(!fixed[y][x]) matrix[y][x]=!!((encoded[cursor++]??0)^((x+y)%2===0?1:0))
      }
    }
  }
  return matrix
}
export function paymentQr(uri:string):string {
  const matrix=paymentMatrix(uri)
  const path=matrix.flatMap((row,y)=>row.flatMap((dark,x)=>dark?['M'+(x+4)+' '+(y+4)+'h1v1h-1z']:[])).join('')
  const size=matrix.length+8
  const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+size+' '+size+'" shape-rendering="crispEdges"><path fill="white" d="M0 0h'+size+'v'+size+'H0z"/><path d="'+path+'"/></svg>'
  return "data:image/svg+xml,"+encodeURIComponent(svg)
}

/** @throws {never} */
/** An invitation to this arcade, for a phone held up to the screen. */
export function qrForInvite(link:string):string {
  if (!/^https?:\/\/[a-z0-9.:-]+\/[^\s]*#\/games\/t\/0x[0-9a-f]{32}$/i.test(link)) return ""
  try { return paymentQr(link) } catch { return "" }
}
export function qrForPayment(uri:string):string {
  if (!/^ethereum:0x[0-9a-f]{40}@8453(?:\/transfer\?address=0x[0-9a-f]{40}&uint256=[0-9]{1,78})?$/i.test(uri)) return ""
  try { return paymentQr(uri) } catch { return "" }
}
