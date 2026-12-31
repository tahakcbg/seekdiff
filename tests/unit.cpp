#include "analysis.hpp"
#include "files.hpp"
#include <fstream>
#include <iostream>
#include <random>
#include <stdexcept>
using namespace sd;

#define REQUIRE(expr)                                                                              \
    do {                                                                                           \
        if (!(expr))                                                                               \
            throw std::runtime_error(#expr);                                                       \
    } while (false)

void ranges() {
    auto verify = [](std::string_view v, int code, Num start, Num length) {
        auto r = parse_range(v, 10).result;
        REQUIRE(r.status == code && r.offset == start && r.length == length);
    };
    verify("bytes=0-0", 206, 0, 1);
    verify("Bytes=8-", 206, 8, 2);
    verify("bytes=-3", 206, 7, 3);
    verify("bytes=-100", 206, 0, 10);
    verify("bytes=3-9999999999999999999999", 206, 3, 7);
    verify("bytes=9999999999999999999999-", 416, 0, 0);
    verify("bytes=9999999999999999999999-9223372036854775808", 200, 0, 10);
    verify("bytes=10-20", 416, 0, 0);
    verify("bytes=-0", 416, 0, 0);
    for (auto s :
         {"bytes=-", "bytes=0-1,3-4", "bytes=5-4", "bytes=1--2", "bytes=+2-3", "items=1-2"})
        verify(s, 200, 0, 10);
    REQUIRE(parse_range("bytes=-1", 0).result.status == 416);
    REQUIRE(canonical("/a/%3F%20?private=yes") == "/a/%3F%20");
    for (auto s : {"/../a", "/%2e./a", "/a%2fb", "/a//b", "/a%00", "/a%", "a"})
        REQUIRE(canonical(s).empty());
}
template <class F> void rejects(F f) {
    try {
        f();
    } catch (const std::exception &) {
        return;
    }
    throw std::runtime_error("expected rejection");
}
void limits() {
    REQUIRE(!parse_limit("10%").exceeded(100, 110));
    REQUIRE(parse_limit("10%").exceeded(99, 109));
    REQUIRE(parse_limit("100%").exceeded(0, 1));
    REQUIRE(!parse_limit("0%").exceeded(0, 0));
    REQUIRE(!parse_limit("2").exceeded(0, 2));
    REQUIRE(parse_limit("2").exceeded(3, 6));
    REQUIRE(!parse_limit("9223372036854775807%")
                 .exceeded(9223372036854775806LL, 9223372036854775807LL));
    for (auto s : {"-1", "", "1e3", "%", "9223372036854775808", "0.1%"})
        rejects([&] { parse_limit(s); });
}
void intervals() {
    std::mt19937 rng(31415);
    for (int trial = 0; trial < 2000; ++trial) {
        Points points[2];
        Num hits[2][100] = {};
        for (int side : {0, 1}) {
            auto count = rng() % 80;
            for (unsigned i = 0; i < count; ++i) {
                auto a = rng() % 101, b = rng() % 101;
                if (a > b)
                    std::swap(a, b);
                points[side].emplace_back(a, 1);
                points[side].emplace_back(b, -1);
                for (auto j = a; j < b; ++j)
                    ++hits[side][j];
            }
            std::sort(points[side].begin(), points[side].end());
        }
        auto diff = differences(points[0], points[1]);
        size_t j = 0;
        for (Num i = 0; i < 100; ++i) {
            if (j < diff.size() && diff[j].end == i)
                ++j;
            if (hits[0][i] == hits[1][i])
                REQUIRE(j == diff.size() || diff[j].start > i);
            else {
                REQUIRE(j < diff.size() && diff[j].start <= i && diff[j].end > i);
                REQUIRE(diff[j].before == hits[0][i] && diff[j].after == hits[1][i]);
            }
        }
    }
}
void traces() {
    std::string path = "unit.jsonl";
    const char *header = R"({"seekdiff":1,"policy":"single-range-v1"})";
    const char *event =
        R"({"request":1,"connection":1,"path":"/a","method":"GET","range":"bytes=1-","status":206,"offset":1,"length":2,"written":1,"complete":false,"start_ns":100,"end_ns":200})";
    auto footer =
        R"({"end":true,"requests":1,"elapsed_ns":300,"exit":0,"files":{"/a":{"size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}}})";
    std::ofstream(path) << header << "\n" << event << "\n";
    rejects([&] { load(path); });
    std::ofstream(path, std::ios::app) << footer << "\n";
    auto run = load(path);
    REQUIRE(run.totals.at("bytes") == 1 && run.totals.at("unique") == 1 &&
            run.totals.at("interrupted") == 1);
    std::ofstream(path, std::ios::app) << footer << "\n";
    rejects([&] { load(path); });
    std::remove(path.c_str());
}
int main() {
    ranges();
    intervals();
    limits();
    traces();
}
