import AppKit
let source=URL(fileURLWithPath:CommandLine.arguments[1])
let directory=URL(fileURLWithPath:CommandLine.arguments[2])
guard let icon=NSImage(contentsOf:source) else {exit(1)}
try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
for logical in [16,32,128,256,512] {
    for scale in [1,2] {
        let size=logical*scale
        let rep=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:size,pixelsHigh:size,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
        let context=NSGraphicsContext(bitmapImageRep:rep)!
        NSGraphicsContext.saveGraphicsState();NSGraphicsContext.current=context
        icon.draw(in:NSRect(x:0,y:0,width:size,height:size),from:.zero,operation:.sourceOver,fraction:1)
        NSGraphicsContext.restoreGraphicsState()
        let name="icon_\(logical)x\(logical)"+(scale==2 ? "@2x" : "")+".png"
        try rep.representation(using:.png,properties:[:])!.write(to:directory.appendingPathComponent(name))
    }
}
