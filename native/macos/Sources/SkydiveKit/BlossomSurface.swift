import Metal

/// A unit disk shared by every frame of a single view. Extra resolution at
/// the edge keeps the six rounded petals stable on a Retina display.
struct BlossomMesh {
    let vertices: MTLBuffer
    let indices: MTLBuffer
    let count: Int

    init?(_ device: MTLDevice) {
        let sectors = 120
        let rings = 12
        var grid = [SIMD2<Float>.zero]
        var triangles: [UInt16] = []
        func vertex(_ sector: Int, _ ring: Int) -> UInt16 {
            ring == 0 ? 0 : UInt16(1 + (ring - 1) * sectors + (sector % sectors))
        }
        for n in 1...rings {
            let radius = 1 - pow(1 - Float(n) / Float(rings), 1.35)
            for i in 0..<sectors {
                let angle = 2 * Float.pi * Float(i) / Float(sectors)
                let p = SIMD2<Float>(cos(angle), sin(angle)) * radius
                grid.append(p)
                let a = vertex(i, n - 1)
                let b = vertex(i, n)
                let c = vertex(i + 1, n)
                triangles += [a, b, c]
                if n > 1 { triangles += [a, c, vertex(i + 1, n - 1)] }
            }
        }
        guard let vertices = device.makeBuffer(bytes: grid, length: grid.count * MemoryLayout<SIMD2<Float>>.stride),
              let indices = device.makeBuffer(bytes: triangles, length: triangles.count * MemoryLayout<UInt16>.stride)
        else { return nil }
        self.vertices = vertices
        self.indices = indices
        count = triangles.count
    }

    static let shader = """
    #include <metal_stdlib>
    using namespace metal;
    struct Point {
        float4 position [[position]];
        float2 material;
        float radius;
    };

    vertex Point surfaceVertex(uint id [[vertex_id]], device const float2 *points [[buffer(0)]],
                               constant float4& input [[buffer(1)]]) {
        float2 base = points[id];
        float r = length(base);
        float phase = input.x;
        float rotation = 0.25 + (input.y > 0.5 ? 0.0 : phase * 0.53);
        // Each meridian ends on the outer arc of the nearest petal.
        float sector = atan2(base.y, base.x + 1e-7);
        float local = sector - round(sector / (M_PI_F / 3.0)) * (M_PI_F / 3.0);
        float tangent = 0.51 * sin(local);
        float boundary = 0.51 * cos(local) + sqrt(0.465 * 0.465 - tangent * tangent);
        float2 screen = float2(cos(rotation) * base.x - sin(rotation) * base.y,
                               sin(rotation) * base.x + cos(rotation) * base.y);
        // Displace inner rings only. Do not inflate the entire silhouette.
        float pulse = 0.043 * sin(phase * 2.3) + 0.045 * input.z * sin(phase * 6.1);
        float interior = (1.0 - smoothstep(0.76, 1.0, r));
        float2 position = screen * boundary * (1.0 + pulse * interior);
        Point result;
        result.position = float4(position.x, -position.y, 0.0, 1.0);
        result.material = screen;
        result.radius = r;
        return result;
    }

    fragment float4 blossom(Point pin [[stage_in]], constant float4& input [[buffer(0)]]) {
        float2 p = pin.material;
        float time = input.x;
        float voice = smoothstep(0.02, 0.75, input.z);
        float3 accent = float3(53.0,102.0,240.0) / 255.0;
        float3 low = mix(float3(0.97,0.98,0.98), float3(0.30,0.49,0.74), input.y);
        float3 rest = low - p.y * mix(float3(0.044), float3(0.03,0.125,0.05), input.y);
        float2 current = float2(0.34 * sin(time * 1.4), -0.32 + 0.13 * cos(time * 1.7));
        float depth = smoothstep(0.0,1.24,length(p-current));
        float3 dye = mix(float3(0.10,0.91,0.94), accent, depth);
        dye.g += 0.06 * sin(4.8 * p.x + 2.5 * time) - 0.06 * p.y;
        float3 face = mix(rest, dye, voice);
        float r = pin.radius;
        float rim = smoothstep(0.55, 1.0, r);
        float shoulder = smoothstep(0.85, 0.985, r);
        float azimuth = atan2(p.y, p.x + 1e-7);
        float gleam = pow(saturate(0.5 + 0.5 * cos(4.0 * azimuth + 0.7)), 4.0);
        float3 silver = mix(float3(0.78,0.84,0.96),float3(0.88,0.99,1.0),voice);
        float3 color = mix(face, mix(float3(1), silver, max(input.y, voice)), rim * (0.59 + 0.10 * voice));
        color = mix(color, float3(1), shoulder * (0.16 + 0.62 * gleam));
        float edge = saturate((1.0 - r) / max(0.0001, fwidth(r)) + 0.5);
        float density = mix(0.69, 0.90, input.y) + 0.05 * voice;
        float opacity = saturate(density + 0.07 * rim - 0.06 * p.y) * edge;
        return float4(saturate(color) * opacity, opacity);
    }
    """
}

