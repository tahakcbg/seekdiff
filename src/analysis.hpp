#pragma once
#include "files.hpp"
#include <optional>
#include <vector>

namespace sd {
using Points = std::vector<std::pair<Num, Num>>;
struct Span {
    Num start, end, before, after;
    bool operator==(const Span &) const = default;
};
std::vector<Span> differences(const Points &before, const Points &after,
                              bool include_shared = false);
struct Limit {
    Num value;
    bool percent;
    bool exceeded(Num before, Num after) const;
};
Limit parse_limit(std::string_view input);

using Metrics = std::map<std::string, Num>;
struct Profile {
    Metrics metrics = {{"requests", 0}, {"get", 0},     {"head", 0},        {"full", 0},
                       {"partial", 0},  {"errors", 0},  {"interrupted", 0}, {"bytes", 0},
                       {"unique", 0},   {"repeated", 0}};
    Points points;
    std::vector<std::pair<Num, Num>> selections;
    std::string hash;
    Num size = -1;
    Num required_size = 0;
    std::optional<Num> full_size;
};
struct Run {
    Pacing pacing;
    Metrics totals;
    std::map<std::string, Profile> files;
    Num exit = 0;
};
using EventSink = std::function<void(const json::object &)>;
Run load(const std::string &path, const EventSink &sink = {});
}
