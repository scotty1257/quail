// Prints its own process id and the one that macOS holds responsible for it, whose permissions it has.
#include <dlfcn.h>
#include <stdio.h>
#include <unistd.h>

int main(void) {
  pid_t (*responsible)(pid_t) = dlsym(RTLD_DEFAULT, "responsibility_get_pid_responsible_for_pid");
  printf("%d %d\n", getpid(), responsible ? responsible(getpid()) : -1);
  return 0;
}
