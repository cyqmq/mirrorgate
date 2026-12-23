using System.Text;
using System.Text.Json;
using MirrorGateDemo;

Console.OutputEncoding = Encoding.UTF8;

try
{
    if (args.Length > 0)
    {
        return RunCommand(args);
    }
    return RunDemo();
}
catch (MirrorGateException ex)
{
    Console.Error.WriteLine($"MirrorGate 错误 [{ex.Code}]: {ex.Message}");
    return 1;
}
catch (DllNotFoundException ex)
{
    Console.Error.WriteLine("找不到 mirrorgate 动态库。请先构建 dist/windows-amd64/mirrorgate.dll，" +
                            "或设置环境变量 MIRRORGATE_DLL 指向库文件。\n" + ex.Message);
    return 2;
}

static int RunDemo()
{
    Console.WriteLine($"MirrorGate 原生库版本: {MirrorGateNative.Version()}");

    // autoProbe=false keeps this offline demo instant. Remove it to let the
    // first scored route measure every mirror.
    using var session = MirrorGateNative.Open("""{"probe":{"autoProbe":false}}""");

    const string releaseUrl = "https://github.com/git/git/archive/refs/tags/v2.43.0.zip";

    // "priority" is deterministic and needs no network. In production use
    // "auto" (speed scoring for archives/releases, latency for everything else).
    var decisionJson = session.Route(releaseUrl, """{"strategy":"priority"}""");
    using (var doc = JsonDocument.Parse(decisionJson))
    {
        var root = doc.RootElement;
        var selected = root.GetProperty("selected");
        Console.WriteLine($"\n路由结果 ({root.GetProperty("effectiveStrategy").GetString()}):");
        Console.WriteLine($"  镜像: {selected.GetProperty("mirrorName").GetString()} ({selected.GetProperty("mirrorId").GetString()})");
        Console.WriteLine($"  地址: {selected.GetProperty("url").GetString()}");
        Console.WriteLine($"  原因: {root.GetProperty("why").GetString()}");
        Console.WriteLine("  候选:");
        foreach (var c in root.GetProperty("candidates").EnumerateArray())
        {
            Console.WriteLine($"    #{c.GetProperty("rank").GetInt32(),-2} {c.GetProperty("mirrorId").GetString(),-18} " +
                              $"eligible={c.GetProperty("eligible").GetBoolean(),-5} score={c.GetProperty("score").GetDouble():0.0000} " +
                              $"{c.GetProperty("reason").GetString()}");
        }
    }

    // Sensitive requests never go to third-party mirrors unless explicitly allowed.
    Console.WriteLine("\n敏感请求 (Authorization) 路由:");
    var sensitive = session.Resolve(releaseUrl, """{"strategy":"auto","sensitive":true}""");
    Console.WriteLine($"  {sensitive}");

    using (var status = JsonDocument.Parse(session.Status()))
    {
        var root = status.RootElement;
        Console.WriteLine($"\n镜像总数: {root.GetProperty("mirrorCount").GetInt32()}，" +
                          $"启用: {root.GetProperty("enabledCount").GetInt32()}，" +
                          $"直连: {root.GetProperty("directEnabled").GetBoolean()}");
    }
    return 0;
}

static int RunCommand(string[] args)
{
    using var session = MirrorGateNative.Open();
    switch (args[0])
    {
        case "status":
            Console.WriteLine(session.Status());
            return 0;
        case "probe":
        {
            var mode = args.Length > 1 ? args[1] : "latency";
            using var report = JsonDocument.Parse(session.Probe(JsonSerializer.Serialize(new { mode })));
            foreach (var r in report.RootElement.GetProperty("results").EnumerateArray())
            {
                Console.WriteLine($"{r.GetProperty("mirrorId").GetString(),-20} ok={r.GetProperty("ok").GetBoolean(),-5}" +
                                  $" latency={r.GetProperty("latencyMs").GetDouble(),8:0.0}ms" +
                                  $" speed={r.GetProperty("speedBps").GetDouble() / 1024.0,10:0.0} KiB/s" +
                                  $" {(r.TryGetProperty("error", out var e) ? e.GetString() : "")}");
            }
            return 0;
        }
        case "route":
        case "resolve":
        {
            if (args.Length < 2) { Console.Error.WriteLine($"用法: {args[0]} <url> [strategy]"); return 2; }
            var opts = JsonSerializer.Serialize(new { strategy = args.Length > 2 ? args[2] : "auto" });
            if (args[0] == "resolve")
            {
                Console.WriteLine(session.Resolve(args[1], opts));
            }
            else
            {
                using var decision = JsonDocument.Parse(session.Route(args[1], opts));
                var sel = decision.RootElement.GetProperty("selected");
                Console.WriteLine(sel.GetProperty("url").GetString());
            }
            return 0;
        }
        case "download":
        {
            if (args.Length < 3) { Console.Error.WriteLine("用法: download <url> <dest> [strategy]"); return 2; }
            var opts = JsonSerializer.Serialize(new { strategy = args.Length > 3 ? args[3] : "auto" });
            Console.WriteLine(session.Download(args[1], args[2], opts));
            return 0;
        }
        case "import":
        {
            if (args.Length < 2) { Console.Error.WriteLine("用法: import <file> [format]"); return 2; }
            var spec = File.ReadAllText(args[1]);
            Console.WriteLine(session.ImportMirrors(spec, args.Length > 2 ? args[2] : "auto"));
            return 0;
        }
        default:
            Console.Error.WriteLine("未知命令。可用: status | probe [latency|speed] | route <url> [strategy] | resolve <url> [strategy] | download <url> <dest> [strategy] | import <file>");
            return 2;
    }
}
