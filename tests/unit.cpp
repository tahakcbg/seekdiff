#include "files.hpp"
#include <iostream>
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
int main() {
    ranges();
}
