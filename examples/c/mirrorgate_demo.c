/*
 * MirrorGate C ABI demo.
 *
 * Windows (MinGW / w64devkit):
 *   gcc mirrorgate_demo.c -I../../ffi/c ../../dist/windows-amd64/mirrorgate.dll -o mirrorgate_demo.exe
 *   mirrorgate_demo.exe
 *
 * Linux:
 *   gcc mirrorgate_demo.c -I../../ffi/c -L../../dist/linux-x64 -lmirrorgate \
 *       -Wl,-rpath,'$ORIGIN' -o mirrorgate_demo
 *
 * Every call returns a heap JSON envelope; release it with mg_free().
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mirrorgate.h"

/* Extract a numeric "handle":123 field from the mg_open envelope. */
static mg_handle parse_handle(const char *json)
{
    const char *p = strstr(json, "\"handle\":");
    if (!p) {
        return 0;
    }
    return (mg_handle)strtoull(p + 9, NULL, 10);
}

static void print_call(const char *label, char *response)
{
    if (!response) {
        printf("%s: <null response>\n", label);
        return;
    }
    printf("%s: %s\n", label, response);
    mg_free(response);
}

int main(void)
{
    printf("MirrorGate native version: %s\n\n", mg_version());

    /* autoProbe=false keeps this offline demo deterministic. */
    char *opened = mg_open("{\"probe\":{\"autoProbe\":false}}");
    if (!opened) {
        fprintf(stderr, "mg_open returned NULL\n");
        return 1;
    }
    mg_handle h = parse_handle(opened);
    mg_free(opened);
    if (h == 0) {
        fprintf(stderr, "could not parse handle from mg_open response\n");
        return 1;
    }

    /* Route a release-like URL using static priority (no network needed). */
    print_call("route",
        mg_route(h,
            "https://github.com/git/git/archive/refs/tags/v2.43.0.zip",
            "{\"strategy\":\"priority\"}"));

    /* Resolve a URL carrying credentials: only direct GitHub is eligible. */
    print_call("sensitive resolve",
        mg_resolve(h,
            "https://github.com/octocat/Hello-World/raw/master/README",
            "{\"strategy\":\"auto\",\"sensitive\":true}"));

    /* Import a custom mirror definition at runtime. */
    print_call("import",
        mg_import_mirrors(h,
            "my-mirror | https://mirror.example.com/{url}",
            "text"));

    char *status = mg_status(h);
    printf("status response bytes: %zu\n", status ? strlen(status) : 0);
    mg_free(status);

    /* Errors are reported as {"ok":false,"error":{...}} rather than crashes. */
    print_call("bad url", mg_route(h, "ftp://example.com/x", NULL));

    print_call("close", mg_close(h));
    print_call("use after close", mg_status(h));
    return 0;
}
