#pragma once
#include "http.hpp"
namespace sd {
int run(const char *root, const char *output, char **command, Pacing pacing = {});
}
