import assert from "node:assert/strict"
import { compileGame } from "../../scripts/compile-games.mjs"
import { attachView } from "../../scripts/attach-view.mjs"

export async function illustratedTakeaway(rules) {
  const view = compileGame(new URL("../../games/takeaway-view.zig",import.meta.url))
  const packaged = await attachView(Buffer.from(rules.slice(2),"hex"),Buffer.from(view.slice(2),"hex"))
  return "0x"+Buffer.from(packaged).toString("hex")
}

// Click actual rendered geometry in the 255×255 square used by the Zig sample.
export async function pickTakeaway(scope, move) {
  const canvas = scope.locator('[data-stage="authored"] canvas')
  await canvas.waitFor()
  const {width,height} = await canvas.boundingBox()
  const side = Math.min(width,height)
  const x = move === null ? 28 : move * 64 - 16
  const y = move === null ? 60 : 210
  await canvas.click({position:{x:(width-side)/2+x*side/255,y:(height-side)/2+y*side/255}})
  await canvas.page().mouse.move(0,0)
}

// Verify painted geometry, then compare complete screenshots of the canvas alone.
export async function boardPixels(page, scope = page, minColours = 3) {
  const canvas = scope.locator("[data-stage] canvas")
  await canvas.waitFor()
  await page.evaluate(()=>window.__nextFrames?.(2) ?? new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  // The floating Commands button can cover a corner of the canvas. It is not part of the board.
  const screen = await canvas.screenshot({scale:"css",style:".ac-trigger{visibility:hidden!important}"})
  const {colours,image} = await canvas.evaluate(async (element,base64)=>{
    const raw = Uint8Array.from(atob(base64),c=>c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([raw],{type:"image/png"}))
    // Chromium can round a fractional element position out to an extra CSS pixel.
    // Exclude the following UI row/column from the game's framebuffer comparison.
    const target = new OffscreenCanvas(element.clientWidth,element.clientHeight)
    if (bitmap.width<target.width || bitmap.width>target.width+1 || bitmap.height<target.height || bitmap.height>target.height+1) {
      throw new Error(`Screenshot ${bitmap.width}×${bitmap.height} differs from canvas ${target.width}×${target.height}.`)
    }
    const ctx = target.getContext("2d")
    ctx.drawImage(bitmap,0,0)
    bitmap.close()
    const pixels = ctx.getImageData(0,0,target.width,target.height).data
    const count = new Map()
    for (let i=0;i<pixels.length;i+=4) {
      const rgb = pixels[i]*65536 + pixels[i+1]*256 + pixels[i+2]
      count.set(rgb,(count.get(rgb) || 0)+1)
    }
    const png = await target.convertToBlob({type:"image/png"})
    return {colours:[...count.values()].filter(n=>n>48).length,image:Array.from(new Uint8Array(await png.arrayBuffer()))}
  },screen.toString("base64"))
  assert.ok(colours>=minColours,`Expected at least ${minColours} painted colours, found ${colours}.`)
  return Buffer.from(image)
}
