// Self-contained two-frame fixture for a moving-target test. No desktop data.
import AppKit
for (index, x) in [160,640].enumerated() {
    let rep = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:800,pixelsHigh:400,bitsPerSample:8,
        samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
    let context=NSGraphicsContext(bitmapImageRep:rep)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current=context
    NSColor.white.setFill()
    NSBezierPath(rect:NSRect(x:0,y:0,width:800,height:400)).fill()
    let dark=NSColor(srgbRed:0.1,green:0.18,blue:0.24,alpha:1)
    let attrs:[NSAttributedString.Key:Any] = [.font:NSFont.systemFont(ofSize:25,weight:.medium),.foregroundColor:dark]
    "Practice     /     Target".draw(at: NSPoint(x:60,y:316),withAttributes:attrs)
    NSColor.systemBlue.setFill()
    NSBezierPath(roundedRect:NSRect(x:x-82,y:162,width:164,height:76),xRadius:16,yRadius:16).fill()
    "Select".draw(at:NSPoint(x:x-36,y:185),withAttributes:[.font:NSFont.systemFont(ofSize:25),.foregroundColor:NSColor.white])
    context.flushGraphics()
    NSGraphicsContext.restoreGraphicsState()
    try rep.representation(using:.jpeg,properties:[.compressionFactor:0.96])!.write(to:URL(fileURLWithPath:"target-\(index+1).jpg"))
}
