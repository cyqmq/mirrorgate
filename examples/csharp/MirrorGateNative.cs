using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace MirrorGateDemo;

/// <summary>Error raised when the native library returns {"ok":false}.</summary>
public sealed class MirrorGateException : Exception
{
    public string Code { get; }
    public MirrorGateException(string code, string message) : base(message) => Code = code;
}

/// <summary>
/// Minimal P/Invoke wrapper around mirrorgate.dll (or libmirrorgate.so / .dylib).
/// All strings crossing the ABI are UTF-8; returned strings are freed with mg_free.
/// </summary>
public static class MirrorGateNative
{
    private const string Lib = "mirrorgate";

    static MirrorGateNative()
    {
        // MIRRORGATE_DLL can point at an explicit library path; otherwise the
        // OS loader searches the application directory and PATH.
        NativeLibrary.SetDllImportResolver(typeof(MirrorGateNative).Assembly, (name, _, _) =>
        {
            if (name != Lib) return IntPtr.Zero;
            var explicitPath = Environment.GetEnvironmentVariable("MIRRORGATE_DLL");
            if (!string.IsNullOrEmpty(explicitPath) && NativeLibrary.TryLoad(explicitPath, out var h))
                return h;
            return IntPtr.Zero;
        });
    }

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_version")]
    private static extern IntPtr NativeVersion();

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_free")]
    private static extern void NativeFree(IntPtr p);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_open")]
    private static extern IntPtr NativeOpen([MarshalAs(UnmanagedType.LPUTF8Str)] string? configJson);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_close")]
    private static extern IntPtr NativeClose(ulong handle);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_status")]
    private static extern IntPtr NativeStatus(ulong handle);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_probe")]
    private static extern IntPtr NativeProbe(ulong handle, [MarshalAs(UnmanagedType.LPUTF8Str)] string? optionsJson);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_route")]
    private static extern IntPtr NativeRoute(ulong handle, [MarshalAs(UnmanagedType.LPUTF8Str)] string targetUrl, [MarshalAs(UnmanagedType.LPUTF8Str)] string? optionsJson);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_resolve")]
    private static extern IntPtr NativeResolve(ulong handle, [MarshalAs(UnmanagedType.LPUTF8Str)] string targetUrl, [MarshalAs(UnmanagedType.LPUTF8Str)] string? optionsJson);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_download")]
    private static extern IntPtr NativeDownload(ulong handle, [MarshalAs(UnmanagedType.LPUTF8Str)] string targetUrl, [MarshalAs(UnmanagedType.LPUTF8Str)] string dest, [MarshalAs(UnmanagedType.LPUTF8Str)] string? optionsJson);

    [DllImport(Lib, CallingConvention = CallingConvention.Cdecl, EntryPoint = "mg_import_mirrors")]
    private static extern IntPtr NativeImportMirrors(ulong handle, [MarshalAs(UnmanagedType.LPUTF8Str)] string spec, [MarshalAs(UnmanagedType.LPUTF8Str)] string? format);

    public static string Version()
    {
        var p = NativeVersion();
        return Marshal.PtrToStringUTF8(p) ?? "";
    }

    /// <summary>Open a session. Throws MirrorGateException on failure.</summary>
    public static MirrorGateSession Open(string? configJson = null)
    {
        var data = CallData(() => NativeOpen(configJson));
        using var doc = JsonDocument.Parse(data);
        var handle = doc.RootElement.GetProperty("handle").GetUInt64();
        return new MirrorGateSession(handle);
    }

    internal static string CallRaw(Func<IntPtr> fn)
    {
        var ptr = fn();
        if (ptr == IntPtr.Zero) throw new MirrorGateException("internal", "native call returned NULL");
        try
        {
            var json = Marshal.PtrToStringUTF8(ptr) ?? "";
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True)
            {
                return root.TryGetProperty("data", out var data) ? data.GetRawText() : "null";
            }
            var code = "internal";
            var message = "unknown native error";
            if (root.TryGetProperty("error", out var err) && err.ValueKind == JsonValueKind.Object)
            {
                if (err.TryGetProperty("code", out var c)) code = c.GetString() ?? code;
                if (err.TryGetProperty("message", out var m)) message = m.GetString() ?? message;
            }
            throw new MirrorGateException(code, message);
        }
        finally
        {
            NativeFree(ptr);
        }
    }

    internal static string CallData(Func<IntPtr> fn) => CallRaw(fn);

    internal static IntPtr Close(ulong handle) => NativeClose(handle);
    internal static IntPtr Status(ulong h) => NativeStatus(h);
    internal static IntPtr Probe(ulong h, string? o) => NativeProbe(h, o);
    internal static IntPtr Route(ulong h, string u, string? o) => NativeRoute(h, u, o);
    internal static IntPtr Resolve(ulong h, string u, string? o) => NativeResolve(h, u, o);
    internal static IntPtr Download(ulong h, string u, string d, string? o) => NativeDownload(h, u, d, o);
    internal static IntPtr ImportMirrors(ulong h, string s, string? f) => NativeImportMirrors(h, s, f);
}

/// <summary>A live native engine handle. Thread-safe for concurrent calls.</summary>
public sealed class MirrorGateSession : IDisposable
{
    private ulong _handle;

    internal MirrorGateSession(ulong handle) => _handle = handle;

    private ulong Handle => _handle != 0 ? _handle : throw new ObjectDisposedException(nameof(MirrorGateSession));

    /// <summary>JSON snapshot of the registry and health state.</summary>
    public string Status() => MirrorGateNative.CallRaw(() => MirrorGateNative.Status(Handle));

    /// <summary>Run probes; optionsJson is core.ProbeOptions, e.g. {"mode":"speed"}.</summary>
    public string Probe(string optionsJson = "") => MirrorGateNative.CallRaw(() => MirrorGateNative.Probe(Handle, optionsJson));

    /// <summary>Full routing decision. optionsJson is core.RouteOptions, e.g. {"strategy":"speed"}.</summary>
    public string Route(string url, string optionsJson = "") => MirrorGateNative.CallRaw(() => MirrorGateNative.Route(Handle, url, optionsJson));

    /// <summary>Selected target URL only.</summary>
    public string Resolve(string url, string optionsJson = "")
    {
        var raw = MirrorGateNative.CallRaw(() => MirrorGateNative.Resolve(Handle, url, optionsJson));
        return JsonSerializer.Deserialize<string>(raw) ?? "";
    }

    /// <summary>Download a URL to a local path. Blocks until finished.</summary>
    public string Download(string url, string dest, string optionsJson = "") =>
        MirrorGateNative.CallRaw(() => MirrorGateNative.Download(Handle, url, dest, optionsJson));

    /// <summary>Merge mirrors from text lines or JSON. format: auto|text|json.</summary>
    public string ImportMirrors(string spec, string format = "auto") =>
        MirrorGateNative.CallRaw(() => MirrorGateNative.ImportMirrors(Handle, spec, format));

    public void Dispose()
    {
        var h = Interlocked.Exchange(ref _handle, 0);
        if (h == 0) return;
        try
        {
            MirrorGateNative.CallRaw(() => MirrorGateNative.Close(h));
        }
        catch (MirrorGateException)
        {
            // Closing should not throw from Dispose; errors here are non-fatal.
        }
    }
}
