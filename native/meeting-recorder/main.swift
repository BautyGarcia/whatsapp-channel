// meeting-recorder: records two mono WAV tracks for `whatsapp-channel meeting`.
//
//   meeting-recorder list-devices
//   meeting-recorder record --mic <uid|default> --other <system|app:<bundle-id>|device:<uid>> --out <dir>
//
// mic.wav is the microphone; other.wav is the far side of the call, taken from
// a Core Audio process tap (macOS 14.4+) or from any input device (BlackHole).
// Both files are 16-bit PCM at the device rate, written and their headers
// patched every 250 ms, so a crash keeps everything up to the last flush.
// meta.json stores the host-clock time of each track's first sample, which
// puts both tracks on one timeline. Events go to stdout as JSON lines.
// Stop with a "stop" line on stdin, EOF, SIGINT or SIGTERM.

import AVFoundation
import AppKit
import AudioToolbox
import CoreAudio
import Foundation

// MARK: - Output

func emit(_ object: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
     let line = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
  }
}

func fail(_ code: String, _ message: String, exitCode: Int32 = 1) -> Never {
  emit(["type": "error", "code": code, "message": message])
  exit(exitCode)
}

// MARK: - Core Audio property helpers

func address(_ selector: AudioObjectPropertySelector,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func scalar<T: Numeric>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T,
               _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> T? {
  var addr = address(selector, scope)
  var size = UInt32(MemoryLayout<T>.size)
  var value = initial
  let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0) }
  return status == noErr ? value : nil
}

func string(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
            _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> String? {
  var addr = address(selector, scope)
  var size = UInt32(MemoryLayout<CFString?>.size)
  var value: CFString? = nil
  let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0) }
  guard status == noErr, let result = value else { return nil }
  return result as String
}

func objectList(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> [AudioObjectID] {
  var addr = address(selector)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(object, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
  var list = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &list) == noErr else { return [] }
  return list
}

func channelCount(_ device: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
  var addr = address(kAudioDevicePropertyStreamConfiguration, scope)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(device, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
  let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16)
  defer { raw.deallocate() }
  guard AudioObjectGetPropertyData(device, &addr, 0, nil, &size, raw) == noErr else { return 0 }
  let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
  return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func allDevices() -> [AudioObjectID] { objectList(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDevices) }

func defaultDevice(_ selector: AudioObjectPropertySelector) -> AudioObjectID? {
  let id = scalar(AudioObjectID(kAudioObjectSystemObject), selector, AudioObjectID(0))
  return (id ?? 0) == 0 ? nil : id
}

func device(uid: String) -> AudioObjectID? {
  allDevices().first { string($0, kAudioDevicePropertyDeviceUID) == uid }
}

func sampleRate(_ device: AudioObjectID) -> Double {
  scalar(device, kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? 0
}

var timebase: mach_timebase_info_data_t = {
  var info = mach_timebase_info_data_t()
  mach_timebase_info(&info)
  return info
}()

func hostSeconds(_ hostTime: UInt64) -> Double {
  Double(hostTime) * Double(timebase.numer) / Double(timebase.denom) / 1e9
}

// MARK: - list-devices

struct AudioProcess { let object: AudioObjectID; let pid: pid_t; let bundleId: String; let output: Bool }

func audioProcesses() -> [AudioProcess] {
  guard #available(macOS 14.4, *) else { return [] }
  return objectList(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyProcessObjectList).compactMap { object in
    let pid = scalar(object, kAudioProcessPropertyPID, pid_t(-1)) ?? -1
    let bundle = string(object, kAudioProcessPropertyBundleID) ?? ""
    let output = (scalar(object, kAudioProcessPropertyIsRunningOutput, UInt32(0)) ?? 0) != 0
    return pid > 0 ? AudioProcess(object: object, pid: pid, bundleId: bundle, output: output) : nil
  }
}

func listDevices() {
  let defaultInput = defaultDevice(kAudioHardwarePropertyDefaultInputDevice)
  var inputs: [[String: Any]] = []
  for id in allDevices() {
    let channels = channelCount(id, kAudioObjectPropertyScopeInput)
    guard channels > 0, let uid = string(id, kAudioDevicePropertyDeviceUID) else { continue }
    // Skip our own private aggregates if a previous run crashed mid-recording.
    if uid.hasPrefix("whatsapp-channel-meeting") { continue }
    inputs.append([
      "uid": uid, "name": string(id, kAudioObjectPropertyName) ?? uid, "channels": channels,
      "sampleRate": sampleRate(id), "isDefault": id == defaultInput,
    ])
  }
  var processes: [[String: Any]] = []
  var seen = Set<String>()
  for process in audioProcesses() {
    let app = NSRunningApplication(processIdentifier: process.pid)
    let name = app?.localizedName ?? process.bundleId
    let key = process.bundleId.isEmpty ? "pid:\(process.pid)" : process.bundleId
    if seen.contains(key) { continue }
    seen.insert(key)
    processes.append(["pid": Int(process.pid), "bundleId": process.bundleId, "name": name, "playingAudio": process.output])
  }
  var tapsSupported = false
  if #available(macOS 14.4, *) { tapsSupported = true }
  let output = defaultDevice(kAudioHardwarePropertyDefaultOutputDevice)
  emit([
    "type": "devices", "inputs": inputs, "processes": processes, "tapsSupported": tapsSupported,
    "defaultOutput": output.flatMap { string($0, kAudioObjectPropertyName) } ?? "",
    "micPermission": micPermission(),
  ])
}

func micPermission() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return "granted"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "undetermined"
  @unknown default: return "unknown"
  }
}

// MARK: - WAV track

final class Track {
  let name: String
  let url: URL
  let sampleRate: Double
  private let handle: FileHandle
  private let lock = NSLock()
  private var pending: [Int16] = []
  private(set) var frames: Int64 = 0
  private(set) var firstHostTime: UInt64 = 0
  private(set) var lastHostTime: UInt64 = 0
  private(set) var lastBufferFrames: Int = 0
  private var levelSum: Double = 0
  private var levelCount: Int = 0
  private(set) var nonZero = false
  var deviceName = ""

  init(name: String, directory: URL, sampleRate: Double) throws {
    self.name = name
    self.sampleRate = sampleRate
    url = directory.appendingPathComponent("\(name).wav")
    FileManager.default.createFile(atPath: url.path, contents: Track.header(rate: sampleRate, dataBytes: 0))
    handle = try FileHandle(forWritingTo: url)
    handle.seekToEndOfFile()
  }

  static func header(rate: Double, dataBytes: UInt32) -> Data {
    var data = Data()
    func u32(_ v: UInt32) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 4)) }
    func u16(_ v: UInt16) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 2)) }
    let sr = UInt32(rate.rounded())
    data.append("RIFF".data(using: .ascii)!); u32(36 + dataBytes); data.append("WAVE".data(using: .ascii)!)
    data.append("fmt ".data(using: .ascii)!); u32(16); u16(1); u16(1); u32(sr); u32(sr * 2); u16(2); u16(16)
    data.append("data".data(using: .ascii)!); u32(dataBytes)
    return data
  }

  /// Called on the Core Audio IO thread. Mixes every channel of every buffer down to mono.
  func consume(_ list: UnsafePointer<AudioBufferList>, _ time: UnsafePointer<AudioTimeStamp>) {
    let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: list))
    var count = 0
    var totalChannels = 0
    for buffer in buffers where buffer.mNumberChannels > 0 && buffer.mData != nil {
      let ch = Int(buffer.mNumberChannels)
      count = max(count, Int(buffer.mDataByteSize) / (4 * ch))
      totalChannels += ch
    }
    guard count > 0, totalChannels > 0 else { return }
    var mono = [Float](repeating: 0, count: count)
    for buffer in buffers where buffer.mNumberChannels > 0 && buffer.mData != nil {
      let ch = Int(buffer.mNumberChannels)
      let n = Int(buffer.mDataByteSize) / (4 * ch)
      let samples = buffer.mData!.assumingMemoryBound(to: Float.self)
      for i in 0..<min(n, count) {
        for c in 0..<ch { mono[i] += samples[i * ch + c] }
      }
    }
    let scale = 1 / Float(totalChannels)
    var chunk = [Int16](repeating: 0, count: count)
    var sum: Double = 0
    var any = false
    for i in 0..<count {
      let v = max(-1, min(1, mono[i] * scale))
      if v != 0 { any = true }
      sum += Double(v * v)
      chunk[i] = Int16(v * 32767)
    }
    let host = (time.pointee.mFlags.rawValue & AudioTimeStampFlags.hostTimeValid.rawValue) != 0 ? time.pointee.mHostTime : mach_absolute_time()
    lock.lock()
    if firstHostTime == 0 { firstHostTime = host }
    lastHostTime = host
    lastBufferFrames = count
    frames += Int64(count)
    pending.append(contentsOf: chunk)
    levelSum += sum
    levelCount += count
    if any { nonZero = true }
    lock.unlock()
  }

  /// Appends pending samples and patches the header so the file is valid after every flush.
  func flush() -> Double {
    lock.lock()
    let chunk = pending
    pending.removeAll(keepingCapacity: true)
    let rms = levelCount > 0 ? sqrt(levelSum / Double(levelCount)) : 0
    levelSum = 0
    levelCount = 0
    let total = frames
    lock.unlock()
    if !chunk.isEmpty {
      chunk.withUnsafeBufferPointer { handle.write(Data(buffer: $0)) }
      let bytes = UInt32(min(Int64(UInt32.max - 36), total * 2))
      handle.seek(toFileOffset: 0)
      handle.write(Track.header(rate: sampleRate, dataBytes: bytes))
      handle.seekToEndOfFile()
      try? handle.synchronize()
    }
    return rms > 0 ? 20 * log10(rms) : -120
  }

  func close() { _ = flush(); try? handle.close() }

  func meta() -> [String: Any] {
    lock.lock(); defer { lock.unlock() }
    let span = hostSeconds(lastHostTime) - hostSeconds(firstHostTime)
    let measured = span > 1 ? Double(frames - Int64(lastBufferFrames)) / span : sampleRate
    return [
      "file": url.lastPathComponent, "device": deviceName, "sampleRate": sampleRate, "frames": frames,
      "firstSampleHostSeconds": firstHostTime == 0 ? NSNull() : hostSeconds(firstHostTime),
      "measuredSampleRate": measured,
      "driftPpm": sampleRate > 0 ? (measured - sampleRate) / sampleRate * 1e6 : 0,
      "silent": !nonZero,
    ]
  }
}

// MARK: - Capture sources

final class Capture {
  let device: AudioObjectID
  let track: Track
  private var proc: AudioDeviceIOProcID?
  var cleanup: () -> Void = {}

  init(device: AudioObjectID, track: Track) {
    self.device = device
    self.track = track
  }

  func start() throws {
    let track = self.track
    var procID: AudioDeviceIOProcID?
    var status = AudioDeviceCreateIOProcIDWithBlock(&procID, device, nil) { _, input, inputTime, _, _ in
      track.consume(input, inputTime)
    }
    guard status == noErr, let id = procID else { throw NSError(domain: "meeting", code: Int(status), userInfo: [NSLocalizedDescriptionKey: "AudioDeviceCreateIOProcID failed (\(status))"]) }
    proc = id
    status = AudioDeviceStart(device, id)
    guard status == noErr else { throw NSError(domain: "meeting", code: Int(status), userInfo: [NSLocalizedDescriptionKey: "AudioDeviceStart failed (\(status))"]) }
  }

  func stop() {
    if let id = proc {
      AudioDeviceStop(device, id)
      AudioDeviceDestroyIOProcID(device, id)
      proc = nil
    }
    cleanup()
    cleanup = {}
  }
}

func inputCapture(uid: String, name: String, directory: URL) throws -> Capture {
  let id: AudioObjectID?
  if uid == "default" { id = defaultDevice(kAudioHardwarePropertyDefaultInputDevice) } else { id = device(uid: uid) }
  guard let dev = id else { fail("device_not_found", "Input device not found: \(uid). Run `whatsapp-channel meeting --setup`.") }
  guard channelCount(dev, kAudioObjectPropertyScopeInput) > 0 else { fail("not_an_input", "Device \(uid) has no input channels.") }
  let track = try Track(name: name, directory: directory, sampleRate: sampleRate(dev))
  track.deviceName = string(dev, kAudioObjectPropertyName) ?? uid
  return Capture(device: dev, track: track)
}

@available(macOS 14.4, *)
func tapCapture(bundlePrefix: String?, directory: URL) throws -> Capture {
  let description: CATapDescription
  var label = "System audio"
  if let prefix = bundlePrefix {
    let matches = audioProcesses().filter { $0.bundleId == prefix || $0.bundleId.hasPrefix(prefix + ".") }
    guard !matches.isEmpty else {
      fail("app_not_running", "No running audio process matches \(prefix). Open the app (and the call) first, or choose system audio with --setup.")
    }
    description = CATapDescription(stereoMixdownOfProcesses: matches.map { $0.object })
    label = "App audio (\(prefix))"
  } else {
    let own = audioProcesses().filter { $0.pid == getpid() }.map { $0.object }
    description = CATapDescription(stereoGlobalTapButExcludeProcesses: own)
  }
  description.uuid = UUID()
  description.name = "whatsapp-channel meeting tap"
  description.isPrivate = true
  description.muteBehavior = .unmuted

  var tap = AudioObjectID(kAudioObjectUnknown)
  var status = AudioHardwareCreateProcessTap(description, &tap)
  guard status == noErr else {
    fail("tap_failed", "Could not create the system audio tap (\(status)). Allow \"System Audio Recording\" for your terminal in System Settings > Privacy & Security > Screen & System Audio Recording.", exitCode: 11)
  }

  guard let output = defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice) ?? defaultDevice(kAudioHardwarePropertyDefaultOutputDevice),
        let outputUID = string(output, kAudioDevicePropertyDeviceUID) else {
    AudioHardwareDestroyProcessTap(tap)
    fail("no_output", "No default output device.")
  }
  let aggregateDescription: [String: Any] = [
    kAudioAggregateDeviceNameKey: "whatsapp-channel meeting",
    kAudioAggregateDeviceUIDKey: "whatsapp-channel-meeting-\(UUID().uuidString)",
    kAudioAggregateDeviceMainSubDeviceKey: outputUID,
    kAudioAggregateDeviceIsPrivateKey: true,
    kAudioAggregateDeviceIsStackedKey: false,
    kAudioAggregateDeviceTapAutoStartKey: true,
    kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
    kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: description.uuid.uuidString]],
  ]
  var aggregate = AudioObjectID(kAudioObjectUnknown)
  status = AudioHardwareCreateAggregateDevice(aggregateDescription as CFDictionary, &aggregate)
  guard status == noErr else {
    AudioHardwareDestroyProcessTap(tap)
    fail("aggregate_failed", "Could not create the capture device (\(status)).")
  }

  var format = AudioStreamBasicDescription()
  var addr = address(kAudioTapPropertyFormat)
  var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
  AudioObjectGetPropertyData(tap, &addr, 0, nil, &size, &format)
  if format.mFormatID != kAudioFormatLinearPCM || (format.mFormatFlags & kAudioFormatFlagIsFloat) == 0 {
    AudioHardwareDestroyAggregateDevice(aggregate)
    AudioHardwareDestroyProcessTap(tap)
    fail("tap_format", "Unexpected tap format \(format.mFormatID) flags \(format.mFormatFlags).")
  }
  let rate = format.mSampleRate > 0 ? format.mSampleRate : sampleRate(aggregate)
  let track = try Track(name: "other", directory: directory, sampleRate: rate)
  track.deviceName = label
  let capture = Capture(device: aggregate, track: track)
  capture.cleanup = {
    AudioHardwareDestroyAggregateDevice(aggregate)
    AudioHardwareDestroyProcessTap(tap)
  }
  return capture
}

// MARK: - record

func value(_ args: [String], _ name: String) -> String? {
  guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
  return args[i + 1]
}

func ensureMicPermission() {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return
  case .notDetermined:
    let done = DispatchSemaphore(value: 0)
    var granted = false
    AVCaptureDevice.requestAccess(for: .audio) { ok in granted = ok; done.signal() }
    done.wait()
    if granted { return }
    fallthrough
  default:
    fail("mic_denied", "Microphone access is denied for your terminal. Open System Settings > Privacy & Security > Microphone, turn on your terminal app (Terminal, iTerm, Warp...), quit it completely and open it again.", exitCode: 10)
  }
}

func iso(_ date: Date) -> String {
  let f = ISO8601DateFormatter()
  f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return f.string(from: date)
}

func record(_ args: [String]) {
  guard let outPath = value(args, "--out") else { fail("usage", "record needs --out <dir>") }
  let micUID = value(args, "--mic") ?? "default"
  let otherSpec = value(args, "--other") ?? "system"
  let directory = URL(fileURLWithPath: outPath)
  try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

  ensureMicPermission()

  var captures: [Capture] = []
  do {
    captures.append(try inputCapture(uid: micUID, name: "mic", directory: directory))
    if otherSpec.hasPrefix("device:") {
      captures.append(try inputCapture(uid: String(otherSpec.dropFirst(7)), name: "other", directory: directory))
    } else if otherSpec == "system" || otherSpec.hasPrefix("app:") {
      guard #available(macOS 14.4, *) else {
        fail("taps_unsupported", "System audio capture needs macOS 14.4 or newer. Use an input device such as BlackHole instead (--setup).")
      }
      captures.append(try tapCapture(bundlePrefix: otherSpec == "system" ? nil : String(otherSpec.dropFirst(4)), directory: directory))
    } else {
      fail("usage", "Unknown --other value: \(otherSpec)")
    }
  } catch {
    fail("setup_failed", error.localizedDescription)
  }

  let startedAt = Date()
  let startHost = hostSeconds(mach_absolute_time())
  func writeMeta(stoppedAt: Date?) {
    var meta: [String: Any] = [
      "version": 1, "startedAt": iso(startedAt), "startHostSeconds": startHost,
      "mic": captures[0].track.meta(), "other": captures[1].track.meta(), "otherSource": otherSpec,
    ]
    if let stop = stoppedAt { meta["stoppedAt"] = iso(stop); meta["durationSeconds"] = stop.timeIntervalSince(startedAt) }
    if let data = try? JSONSerialization.data(withJSONObject: meta, options: [.prettyPrinted, .sortedKeys]) {
      try? data.write(to: directory.appendingPathComponent("meta.json"), options: .atomic)
    }
  }

  // Starting a tap can block inside Core Audio while macOS shows the
  // "System Audio Recording" prompt, so say so if it takes a while.
  final class Flag: @unchecked Sendable { var value = false }
  let started = Flag()
  DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
    if !started.value {
      emit(["type": "warning", "code": "waiting_permission", "message": "Still starting the audio capture. macOS is probably showing a permission prompt for your terminal (Microphone or System Audio Recording): click Allow. If no prompt is visible, open System Settings > Privacy & Security > Screen & System Audio Recording and enable your terminal under System Audio Recording Only."])
    }
  }
  for capture in captures {
    emit(["type": "starting", "track": capture.track.name, "device": capture.track.deviceName])
    do { try capture.start() } catch {
      captures.forEach { $0.stop() }
      fail("start_failed", "\(capture.track.name): \(error.localizedDescription)")
    }
  }
  started.value = true
  writeMeta(stoppedAt: nil)
  emit(["type": "started", "dir": directory.path, "mic": captures[0].track.deviceName, "other": captures[1].track.deviceName,
        "micRate": captures[0].track.sampleRate, "otherRate": captures[1].track.sampleRate])

  var stopping = false
  let stopNow: () -> Void = {
    if stopping { return }
    stopping = true
    captures.forEach { $0.stop() }
    captures.forEach { $0.track.close() }
    let stoppedAt = Date()
    writeMeta(stoppedAt: stoppedAt)
    emit(["type": "stopped", "dir": directory.path, "durationSeconds": stoppedAt.timeIntervalSince(startedAt),
          "micSilent": !captures[0].track.nonZero, "otherSilent": !captures[1].track.nonZero])
    exit(0)
  }

  signal(SIGINT, SIG_IGN)
  signal(SIGTERM, SIG_IGN)
  let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  sigint.setEventHandler(handler: stopNow)
  sigint.resume()
  let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  sigterm.setEventHandler(handler: stopNow)
  sigterm.resume()

  if !args.contains("--ignore-stdin") { Thread.detachNewThread {
    while let line = readLine() {
      if line.trimmingCharacters(in: .whitespaces).lowercased() == "stop" { break }
    }
    DispatchQueue.main.async(execute: stopNow)
  } }

  var warned = Set<String>()
  var ticks = 0
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
  timer.setEventHandler {
    if stopping { return }
    ticks += 1
    let mic = captures[0].track.flush()
    let other = captures[1].track.flush()
    let elapsed = Date().timeIntervalSince(startedAt)
    emit(["type": "level", "elapsed": (elapsed * 10).rounded() / 10, "mic": (mic * 10).rounded() / 10, "other": (other * 10).rounded() / 10])
    if ticks % 20 == 0 { writeMeta(stoppedAt: nil) }
    // Denied permissions show up as perfect digital silence, not as errors.
    if elapsed > 8 {
      if !captures[0].track.nonZero && !warned.contains("mic") {
        warned.insert("mic")
        emit(["type": "warning", "code": "mic_silent", "message": "The microphone track is pure digital silence. Check System Settings > Privacy & Security > Microphone for your terminal, or that the right input is selected."])
      }
      if !captures[1].track.nonZero && !warned.contains("other") && elapsed > 15 {
        warned.insert("other")
        emit(["type": "warning", "code": "other_silent", "message": "The other-side track is pure digital silence so far. If audio is playing, allow your terminal in System Settings > Privacy & Security > Screen & System Audio Recording (System Audio Recording Only), then restart the terminal."])
      }
    }
  }
  timer.resume()
  dispatchMain()
}

// MARK: - main

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "list-devices": listDevices(); exit(0)
case "record": record(Array(args.dropFirst()))
case "mic-permission":
  ensureMicPermission(); emit(["type": "permission", "mic": micPermission()]); exit(0)
default:
  FileHandle.standardError.write("usage: meeting-recorder list-devices | record --mic <uid|default> --other <system|app:<bundle>|device:<uid>> --out <dir> | mic-permission\n".data(using: .utf8)!)
  exit(2)
}
