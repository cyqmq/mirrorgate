// Minimal Android sample for the MirrorGate gomobile AAR.
//
// 1. Build the AAR:  scripts/build-mobile.sh  (or scripts/build-mobile.ps1)
// 2. Copy dist/android/mirrorgate.aar into app/libs/ and add it as a dependency:
//
//      implementation(files("libs/mirrorgate.aar"))
//
// 3. The generated Java API lives in package com.mirrorgate:
//      com.mirrorgate.Mirrorgate  (static: version(), open(configJson))
//      com.mirrorgate.Session     (status, probe, route, resolve, download,
//                                  importMirrors, close)
//    It is produced by gomobile with -javapkg=com (the Go package name
//    "mirrorgate" becomes the last Java package segment).
//
// All payloads are JSON strings; failures raise java.lang.Exception whose
// message matches the Go error text.

package com.example.mirrorgate

import com.mirrorgate.Mirrorgate
import com.mirrorgate.Session
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

class MirrorGateRepository(private val filesDir: File) {

    private var session: Session? = null

    /** Must be called off the main thread: probing and downloads do network I/O. */
    suspend fun resolveRelease(owner: String, repo: String, tag: String, asset: String): String =
        withContext(Dispatchers.IO) {
            val s = session ?: Mirrorgate.open(defaultConfig()).also { session = it }
            val url = "https://github.com/$owner/$repo/releases/download/$tag/$asset"
            s.resolve(url, """{"strategy":"auto"}""")
        }

    /** Downloads with resume + failover; route + transfer happen in native code. */
    suspend fun downloadRelease(
        owner: String,
        repo: String,
        tag: String,
        asset: String,
        onProgress: (String) -> Unit = {},
    ): String = withContext(Dispatchers.IO) {
        val s = session ?: Mirrorgate.open(defaultConfig()).also { session = it }
        val url = "https://github.com/$owner/$repo/releases/download/$tag/$asset"
        val dest = File(filesDir, asset).absolutePath
        onProgress("downloading $asset")
        // Returns a JSON DownloadResult. Use expectedSha256 when you know it.
        val result = s.download(url, dest, """{"strategy":"auto","maxCandidates":4}""")
        onProgress(result)
        result
    }

    /** Runs a latency probe and returns the JSON ProbeReport. */
    suspend fun probeLatency(): String = withContext(Dispatchers.IO) {
        val s = session ?: Mirrorgate.open(defaultConfig()).also { session = it }
        s.probe("""{"mode":"latency"}""")
    }

    /** Call from Activity.onDestroy / ViewModel.onCleared. */
    fun close() {
        session?.close()
        session = null
    }

    private fun defaultConfig(): String =
        // Point stateFile at app-private storage to remember health across launches.
        """{"stateFile":${jsonString(File(filesDir, "mirrorgate-state.json").absolutePath)}}"""

    private fun jsonString(value: String): String =
        "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
}

/*
Usage from an Activity (lifecycleScope):

    val repo = MirrorGateRepository(filesDir)
    lifecycleScope.launch {
        try {
            val url = repo.resolveRelease("git", "git", "v2.43.0", "git-2.43.0.tar.gz")
            Log.i("MirrorGate", "best URL: $url")
            repo.downloadRelease("git", "git", "v2.43.0", "git-2.43.0.tar.gz") { Log.i("MirrorGate", it) }
        } catch (e: Exception) {
            Log.e("MirrorGate", "failed: ${e.message}")
        }
    }
*/
