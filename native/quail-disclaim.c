// native/quail-disclaim.c: becomes the program, keeping its process id, answerable to macOS for itself.
#include <dlfcn.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>

extern char **environ;

int main(int argc, char **argv) {
  if (argc < 2) return 64;
  int (*disclaim)(posix_spawnattr_t *, int) = dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
  posix_spawnattr_t how;
  if (!disclaim || posix_spawnattr_init(&how) || posix_spawnattr_setflags(&how, POSIX_SPAWN_SETEXEC) ||
      disclaim(&how, 1)) {
    fputs("quail-disclaim: this macOS can't start a program with permissions of its own\n", stderr);
    return 126;
  }
  int why = posix_spawnp(NULL, argv[1], NULL, &how, argv + 1, environ);  // returns only when it failed
  fprintf(stderr, "quail-disclaim: %s: %s\n", argv[1], strerror(why));
  return 127;
}
