import Foundation
import Vision
import ImageIO

do {
    guard CommandLine.arguments.count == 2 else { throw NSError(domain: "OCR", code: 1) }
    let url = URL(fileURLWithPath: CommandLine.arguments[1])
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    let supported = try request.supportedRecognitionLanguages()
    request.recognitionLanguages = ["zh-Hans", "en-US"].filter { supported.contains($0) }
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(url: url).perform([request])
    let lines = (request.results ?? []).compactMap { observation -> [String: Any]? in
        guard let text = observation.topCandidates(1).first else { return nil }
        let rect = observation.boundingBox
        return ["text": text.string, "confidence": text.confidence,
                "box": [rect.origin.x, rect.origin.y, rect.size.width, rect.size.height]]
    }
    let data = try JSONSerialization.data(withJSONObject: ["engine": "Apple Vision", "lines": lines])
    print(String(data: data, encoding: .utf8)!)
} catch {
    FileHandle.standardError.write(Data(String(describing: error).utf8))
    exit(1)
}
