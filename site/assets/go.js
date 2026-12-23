/* Static client-side redirect preview used when site-config.js has no goBase. */
(function () {
  "use strict";

  const core = window.MirrorGateCore;
  const $ = function (id) { return document.getElementById(id); };

  function isHttpUrl(value) {
    if (typeof value !== "string") return false;
    try {
      const u = new URL(value);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch (e) {
      return false;
    }
  }

  function setActions(links) {
    const wrap = $("go-actions");
    wrap.textContent = "";
    links.forEach(function (item) {
      if (!item || !isHttpUrlSafe(item.href)) return;
      const a = document.createElement("a");
      a.className = "btn " + (item.primary ? "btn-primary" : "");
      a.href = item.href;
      a.textContent = item.label;
      if (item.external) {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
      wrap.appendChild(a);
    });
  }

  function isHttpUrlSafe(href) {
    if (href === "./index.html" || href === "./index.html#console") return true;
    return isHttpUrl(href);
  }

  function backLink() {
    return { label: "返回路由台", href: "./index.html#console" };
  }

  function fail(message, info) {
    $("go-title").textContent = "无法跳转";
    $("go-status").textContent = message;
    $("go-progress").hidden = true;
    const links = [];
    if (info && isHttpUrl(info.full)) {
      links.push({ label: "打开原链接", href: info.full, primary: true, external: true });
    }
    links.push(backLink());
    setActions(links);
  }

  function go(target, mirrorName, info, reason) {
    if (!isHttpUrl(target)) {
      fail("生成了无效的目标地址，已取消跳转。", info);
      return;
    }
    // Only GitHub hosts, direct pass-through, or an allowlisted mirror URL
    // produced by the routing core can reach here.
    $("go-title").textContent = "即将前往 " + (mirrorName || "GitHub");
    $("go-status").textContent = (reason || "已根据推荐结果生成加速链接") + "。如果没有自动跳转，请点击下方按钮。";
    const targetEl = $("go-target");
    targetEl.hidden = false;
    targetEl.textContent = target;
    setActions([
      { label: "立即前往", href: target, primary: true, external: true },
      { label: "GitHub 直连", href: info.full, external: true },
      backLink(),
    ]);
    window.location.replace(target);
  }

  async function main() {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("url") || "";
    const via = (params.get("via") || "").trim().toLowerCase();
    const parsed = core.parseGitHubInput(raw);
    if (!parsed.ok) {
      fail("链接参数无效：" + parsed.error, null);
      return;
    }
    const info = parsed.info;
    if (info.directOnly) {
      go(info.full, "GitHub（直连）", info, "该链接不在镜像加速范围内，直接访问原地址");
      return;
    }
    if (via === "direct") {
      go(info.full, "GitHub 直连", info, "按 via=direct 直接访问 GitHub");
      return;
    }

    let data;
    try {
      const res = await fetch("./data/mirrors.json", { cache: "no-cache" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      data = await res.json();
      if (!data || !Array.isArray(data.mirrors)) throw new Error("数据格式无效");
    } catch (err) {
      go(info.full, "GitHub 直连", info, "镜像目录加载失败，已回退到 GitHub");
      return;
    }

    let target = "";
    let mirrorName = "";
    let reason = "";
    if (via) {
      const mirror = data.mirrors.find(function (m) {
        return !m.offlineSince && (String(m.id).toLowerCase() === via || String(m.host).toLowerCase() === via);
      });
      if (!mirror) {
        go(info.full, "GitHub 直连", info, "未找到 via 指定的镜像，已改为直连");
        return;
      }
      const built = core.mirrorURL(mirror, info);
      if (!built) {
        go(info.full, "GitHub 直连", info, "该镜像不支持此链接类型，已改为直连");
        return;
      }
      target = built;
      mirrorName = mirror.name || mirror.host || mirror.id;
      reason = "按 via=" + via + " 使用指定镜像";
    } else {
      const ranking = core.rankCandidates({
        mirrors: data.mirrors,
        direct: data.direct,
        info: info,
        strategy: "auto",
        probes: {},
        now: Date.now(),
      });
      if (ranking.recommended) {
        target = ranking.recommended.url;
        mirrorName = ranking.recommended.mirror.name || ranking.recommended.mirror.host || ranking.recommended.mirror.id;
        reason = "按基线排序选择了综合得分最高的可用镜像（" + ranking.recommended.score100 + " 分）";
      } else {
        go(info.full, "GitHub 直连", info, "当前没有可用镜像，已回退到 GitHub");
        return;
      }
    }
    go(target, mirrorName, info, reason);
  }

  main();
})();
