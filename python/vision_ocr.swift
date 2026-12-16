// macOS-only Apple Vision OCR (local, zero LLM tokens). python/ocr_and_extract.py compiles and calls it.
// On Linux (or when swiftc is missing) the Python extractor falls back to tesseract (kor+eng).
//
//   vision-ocr [--json] <image or folder> ...
//
// Plain text output by default (blank line between files); with --json: {"results":[{"file","ok","text","error"}]}.
// Recognised fragments whose vertical positions overlap are joined into one line from left to right
// (so a table row such as "지원금 | 500만원" is not split apart).

import AppKit
import Foundation
import Vision

let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "webp", "tif", "tiff", "bmp", "gif"]
// Posters and detail images can be very tall. Feeding them whole smears the glyphs, so taller images are cut into overlapping tiles.
let tileHeight = 3000
let tileOverlap = 120

struct Piece { let text: String; let x: CGFloat; let midY: CGFloat; let height: CGFloat }

func recognize(_ image: CGImage) throws -> [String] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["ko-KR", "en-US"]
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    let pieces: [Piece] = (request.results ?? []).compactMap { observation in
        guard let best = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox // 원점 왼쪽 아래, 0~1
        return Piece(text: best.string, x: box.minX, midY: box.midY, height: box.height)
    }
    var rows: [[Piece]] = []
    for piece in pieces.sorted(by: { $0.midY > $1.midY }) {
        if let head = rows.last?.first, abs(head.midY - piece.midY) < min(head.height, piece.height) * 0.5 {
            rows[rows.count - 1].append(piece)
        } else {
            rows.append([piece])
        }
    }
    return rows.map { row in row.sorted { $0.x < $1.x }.map(\.text).joined(separator: " ") }
}

func ocr(_ path: String) throws -> String {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { throw NSError(domain: "vision-ocr", code: 1, userInfo: [NSLocalizedDescriptionKey: "cannot open image"]) }
    if image.height <= tileHeight { return try recognize(image).joined(separator: "\n") }
    var lines: [String] = []
    var top = 0
    while top < image.height {
        let height = min(tileHeight, image.height - top)
        guard let tile = image.cropping(to: CGRect(x: 0, y: top, width: image.width, height: height)) else { break }
        // Lines read twice in the overlap are removed by comparing them with the previous few lines.
        let recent = Set(lines.suffix(6))
        lines += try recognize(tile).enumerated().filter { $0.offset >= 6 || !recent.contains($0.element) }.map(\.element)
        if top + height >= image.height { break }
        top += tileHeight - tileOverlap
    }
    return lines.joined(separator: "\n")
}

func expand(_ path: String) -> [String] {
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory), isDirectory.boolValue else { return [path] }
    let names = (try? FileManager.default.contentsOfDirectory(atPath: path)) ?? []
    return names.filter { imageExtensions.contains(($0 as NSString).pathExtension.lowercased()) }
        .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        .map { (path as NSString).appendingPathComponent($0) }
}

var arguments = Array(CommandLine.arguments.dropFirst())
let asJson = arguments.contains("--json")
arguments.removeAll { $0 == "--json" }
if arguments.isEmpty {
    FileHandle.standardError.write("usage: vision-ocr [--json] <image or folder> ...\n".data(using: .utf8)!)
    exit(2)
}

var results: [[String: Any]] = []
for file in arguments.flatMap(expand) {
    autoreleasepool {
        do { results.append(["file": file, "ok": true, "text": try ocr(file)]) }
        catch { results.append(["file": file, "ok": false, "text": "", "error": error.localizedDescription]) }
    }
}

if asJson {
    let data = try JSONSerialization.data(withJSONObject: ["results": results])
    FileHandle.standardOutput.write(data)
} else {
    print(results.map { $0["text"] as? String ?? "" }.joined(separator: "\n\n"))
}
exit(results.contains { $0["ok"] as? Bool == true } ? 0 : 1)
