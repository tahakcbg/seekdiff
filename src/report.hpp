#pragma once
#include "analysis.hpp"

namespace sd {
struct Options {
    bool json = false, allow_changes = false, all = false;
    std::map<std::string, std::string> limits;
};
int report(const Run *before, const Run &after, const Options &options);
}
