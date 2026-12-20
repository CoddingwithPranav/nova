import ExpoModulesCore

// iOS is not built yet (Android first). The module answers so the JS side can
// tell "unsupported" from "broken": no routes, and voice refuses to start.
public class AudioRouteModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AudioRoute")
    Events("onFrame", "onRoutesChanged", "onSpeaking", "onMediaButton", "onError")
    Function("listRoutes") { () -> [[String: Any]] in [] }
    Function("setRoute") { (_: String?) -> Bool in false }
    Function("startVoice") { () -> Bool in false }
    Function("stopVoice") {}
    Function("playOpen") { (_: Int) in }
    Function("playWrite") { (_: Data) in }
    Function("playFlush") {}
  }
}
