#include "http.hpp"
#include <algorithm>
#include <charconv>
#include <limits>
#include <optional>

namespace sd {
namespace {
std::optional<Num> decimal(std::string_view s) {
    if (s.empty() || s.find_first_not_of("0123456789") != s.npos)
        return {};
    Num n;
    if (std::from_chars(s.data(), s.data() + s.size(), n).ec != std::errc{})
        return std::numeric_limits<Num>::max();
    return n;
}
std::string_view trim(std::string_view s) {
    while (!s.empty() && (s.front() == ' ' || s.front() == '\t'))
        s.remove_prefix(1);
    while (!s.empty() && (s.back() == ' ' || s.back() == '\t'))
        s.remove_suffix(1);
    return s;
}
bool matches(const Request &req, http::field f, const std::string &tag, bool weak) {
    auto [it, last] = req.equal_range(f);
    for (; it != last; ++it) {
        auto s = trim(it->value());
        if (s == "*")
            return true;
        while (!s.empty()) {
            bool w = s.starts_with("W/");
            if (w)
                s.remove_prefix(2);
            if (!s.starts_with('"'))
                break;
            auto end = s.find('"', 1);
            if (end == s.npos)
                break;
            auto item = s.substr(0, end + 1);
            s = trim(s.substr(end + 1));
            if (!s.empty() && s.front() != ',')
                break;
            if ((weak || !w) && item == tag)
                return true;
            if (!s.empty())
                s = trim(s.substr(1));
        }
    }
    return false;
}
std::optional<time_t> date(const Request &r, http::field f) {
    if (r.count(f) != 1)
        return {};
    std::string s(r[f]);
    for (auto format : {"%a, %d %b %Y %T GMT", "%A, %d-%b-%y %T GMT", "%a %b %e %T %Y"}) {
        std::tm tm{};
        auto end = strptime(s.c_str(), format, &tm);
        if (end && !*end) {
            auto original = tm;
            auto t = timegm(&tm);
            if (original.tm_mday == tm.tm_mday && original.tm_mon == tm.tm_mon)
                return t;
        }
    }
    return {};
}
}

std::string http_date(time_t t) {
    std::tm tm{};
    gmtime_r(&t, &tm);
    char buf[64];
    std::strftime(buf, sizeof buf, "%a, %d %b %Y %T GMT", &tm);
    return buf;
}

Range parse_range(std::string_view v, Num size) {
    Selection full{200, 0, size};
    if (!v.starts_with("bytes=") &&
        !(v.size() >= 6 && boost::beast::iequals(v.substr(0, 6), "bytes=")))
        return {"unsupported", full};
    auto spec = v.substr(6);
    if (spec.find(',') != v.npos)
        return {"multiple", full};
    auto dash = spec.find('-');
    Range invalid{"invalid", full};
    if (dash == v.npos)
        return invalid;
    auto first = spec.substr(0, dash), last = spec.substr(dash + 1);
    auto a = decimal(first), b = decimal(last);
    if ((!a && !first.empty()) || (!b && !last.empty()) || (!a && !b) || (a && b && *a > *b))
        return invalid;
    if (a && b && *a == std::numeric_limits<Num>::max() && *a == *b) {
        first.remove_prefix(first.find_first_not_of('0'));
        last.remove_prefix(last.find_first_not_of('0'));
        if (first.size() > last.size() || (first.size() == last.size() && first > last))
            return invalid;
    }
    std::string label(v);
    if (!size || (a && *a >= size) || (!a && b == 0))
        return {label, {416}};
    if (!a) {
        auto n = std::min(size, *b);
        return {label, {206, size - n, n}};
    }
    auto end = b ? std::min(size - 1, *b) : size - 1;
    return {label, {206, *a, end - *a + 1}};
}

Selection select(const Request &r, const Range &range, const std::string &tag, time_t modified,
                 Num size) {
    using F = http::field;
    if (r.count(F::if_match)) {
        if (!matches(r, F::if_match, tag, false))
            return {412};
    } else if (auto t = date(r, F::if_unmodified_since); t && modified > *t)
        return {412};
    if (r.count(F::if_none_match)) {
        if (matches(r, F::if_none_match, tag, true))
            return {304};
    } else if (auto t = date(r, F::if_modified_since); t && modified <= *t)
        return {304};
    if (r.method() != http::verb::get || !r.count(F::range) ||
        (r.count(F::if_range) && (r.count(F::if_range) != 1 || r[F::if_range] != tag)))
        return {200, 0, size};
    return range.result;
}
}
