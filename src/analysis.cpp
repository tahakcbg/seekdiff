#include "analysis.hpp"
#include <algorithm>
#include <charconv>
#include <fstream>
#include <limits>
#include <queue>
#include <set>
#include <unordered_map>

namespace sd {
namespace {
void require(bool condition, const char *message) {
    if (!condition)
        throw std::runtime_error(message);
}
void add(Num &counter, Num increment) {
    require(increment >= 0 && counter <= std::numeric_limits<Num>::max() - increment,
            "counter overflow");
    counter += increment;
}
Num number(const json::object &o, const char *key) {
    auto n = o.at(key).as_int64();
    require(n >= 0, "negative field");
    return n;
}
std::string string(const json::object &o, const char *key) {
    return std::string(o.at(key).as_string());
}
Num consume(const Points &p, size_t &i, Num pos) {
    Num delta = 0;
    while (i < p.size() && p[i].first == pos)
        delta += p[i++].second;
    return delta;
}
}

std::vector<Span> differences(const Points &a, const Points &b, bool include_shared) {
    std::vector<Span> out;
    size_t i = 0, j = 0;
    Num left = 0, right = 0, prev = 0;
    while (i < a.size() || j < b.size()) {
        Num x =
            (j == b.size() || (i < a.size() && a[i].first < b[j].first)) ? a[i].first : b[j].first;
        if ((left != right || (include_shared && left)) && x > prev) {
            if (!out.empty() && out.back().end == prev && out.back().before == left &&
                out.back().after == right)
                out.back().end = x;
            else
                out.push_back({prev, x, left, right});
        }
        left += consume(a, i, x);
        right += consume(b, j, x);
        prev = x;
    }
    return out;
}

Limit parse_limit(std::string_view s) {
    bool percent = s.ends_with('%');
    if (percent)
        s.remove_suffix(1);
    Num value = 0;
    auto [end, ec] = std::from_chars(s.data(), s.data() + s.size(), value);
    if (ec != std::errc{} || end != s.data() + s.size() || s.starts_with('-'))
        throw std::runtime_error("expected nonnegative integer or integer percentage");
    return {value, percent};
}
bool Limit::exceeded(Num before, Num after) const {
    if (after <= before)
        return false;
    if (!percent)
        return after - before > value;
    return __int128_t(after - before) * 100 > __int128_t(before) * value;
}

namespace {
struct Reader {
    Run run;
    struct Timing {
        Num id, start, end;
    };
    std::vector<Timing> times;
    std::unordered_map<Num, Num> connections;
    Num last_end = 0;
    void event(const json::object &o) {
        auto id = number(o, "request"), c = number(o, "connection");
        auto start = number(o, "start_ns"), end = number(o, "end_ns");
        require(id && c, "invalid request or connection ID");
        require(start >= connections[c] && start <= end && end >= last_end, "invalid timing");
        connections[c] = last_end = end;
        times.push_back({id, start, end});
        auto path = string(o, "path"), method = string(o, "method");
        auto status = number(o, "status"), off = number(o, "offset"), len = number(o, "length"),
             written = number(o, "written");
        bool complete = o.at("complete").as_bool();
        bool get = method == "GET", head = method == "HEAD";
        require(get || head || method == "OTHER", "invalid method");
        require(path.empty() || canonical(path) == path, "invalid path");
        require(status == 200 || status == 206 || status == 304 || status == 400 || status == 404 ||
                    status == 405 || status == 412 || status == 416 || status == 417,
                "unexpected status");
        require((status == 400 || status == 417) ||
                    (status == 405 ? !get && !head : !path.empty() && (get || head)),
                "inconsistent method or path");
        require((status == 206 && get && len > 0) || (status == 200 && !off) ||
                    (status != 206 && status != 200 && !off && !len),
                "invalid selection");
        require(written <= len && (get || !written) && (!complete || !get || written == len),
                "invalid write count");
        auto &file = run.files[path];
        auto range = string(o, "range");
        bool classified =
            range.empty() || range == "multiple" || range == "invalid" || range == "unsupported";
        require(classified || parse_range(range, 1).label == range, "invalid range label");
        if (status == 206 || status == 416) {
            require(!classified && get, "missing byte range");
            pending.push_back({&file, std::move(range), {static_cast<int>(status), off, len}});
        }
        if (status == 200) {
            require(!file.full_size || *file.full_size == len,
                    "inconsistent representation length");
            file.full_size = len;
        }
        if (status < 400 || status == 412 || status == 416) {
            Num bound = off;
            add(bound, len);
            file.required_size = std::max(file.required_size, bound);
            opened.insert(path);
            if (get && (status == 200 || status == 206))
                file.selections.emplace_back(off, bound);
        }
        if (written) {
            file.points.emplace_back(off, 1);
            file.points.emplace_back(off + written, -1);
        }
        auto &m = file.metrics;
        ++m["requests"];
        m["get"] += get;
        m["head"] += head;
        m["full"] += get && status == 200;
        m["partial"] += status == 206;
        m["errors"] += status >= 400;
        m["interrupted"] += !complete;
        add(m["bytes"], written);
    }
    struct CheckRange {
        Profile *file;
        std::string range;
        Selection plan;
    };
    std::vector<CheckRange> pending;
    std::set<std::string> opened;
    void finish(const json::object &o) {
        require(o.at("end").as_bool() && number(o, "requests") == static_cast<Num>(times.size()),
                "request count mismatch");
        run.exit = number(o, "exit");
        auto elapsed = number(o, "elapsed_ns");
        require(run.exit <= 255 && elapsed >= last_end, "invalid run footer");
        const auto &files = o.at("files").as_object();
        require(files.size() == opened.size(), "fixture count mismatch");
        run.totals = Profile{}.metrics;
        for (auto &[path, f] : run.files) {
            if (opened.contains(path)) {
                auto &info = files.at(path).as_object();
                f.size = number(info, "size");
                f.hash = string(info, "sha256");
                require(f.hash.size() == 64 &&
                            f.hash.find_first_not_of("0123456789abcdefABCDEF") == std::string::npos,
                        "invalid SHA-256");
                for (auto &c : f.hash)
                    c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
                require(f.size >= f.required_size && (!f.full_size || f.size == *f.full_size),
                        "inconsistent file size");
            }
            std::sort(f.selections.begin(), f.selections.end());
            std::sort(f.points.begin(), f.points.end());
            auto &unique = f.metrics["unique"];
            Num depth = 0, previous = 0;
            for (auto [pos, delta] : f.points) {
                if (depth)
                    add(unique, pos - previous);
                depth += delta;
                previous = pos;
            }
            f.metrics["repeated"] = f.metrics["bytes"] - unique;
            for (auto &[name, count] : f.metrics)
                add(run.totals[name], count);
        }
        for (auto &[file, range, plan] : pending) {
            auto expected = parse_range(range, file->size).result;
            require(plan.status == expected.status && plan.offset == expected.offset &&
                        plan.length == expected.length,
                    "range and selection disagree");
        }
        std::sort(times.begin(), times.end(), [](auto a, auto b) { return a.id < b.id; });
        std::priority_queue<Num, std::vector<Num>, std::greater<>> active;
        Num peak = 0, previous = 0, next = 1;
        for (auto [id, start, end] : times) {
            require(id == next++ && start >= previous, "invalid dispatch order");
            previous = start;
            while (!active.empty() && active.top() <= start)
                active.pop();
            if (start < end)
                active.push(end);
            peak = std::max(peak, static_cast<Num>(active.size()));
        }
        run.totals["peak"] = peak;
        run.totals["connections"] = static_cast<Num>(connections.size());
        run.totals["elapsed_ns"] = elapsed;
    }
};
}
Run load(const std::string &path, const EventSink &sink) {
    std::ifstream in(path);
    if (!in)
        throw std::runtime_error("cannot open " + path);
    Reader reader;
    std::string line;
    size_t row = 0;
    bool done = false;
    try {
        while (std::getline(in, line)) {
            ++row;
            require(!done, "data after end");
            auto obj = json::parse(line);
            auto &o = obj.as_object();
            if (row == 1) {
                require(number(o, "seekdiff") == 1, "unsupported trace version");
                auto policy = string(o, "policy");
                if (policy == "paced-single-range-v1") {
                    reader.run.pacing = {number(o, "delay_ms"), number(o, "rate_kib")};
                    require(reader.run.pacing.valid() && reader.run.pacing.enabled(),
                            "invalid pacing");
                } else
                    require(policy == "single-range-v1" && !o.contains("delay_ms") &&
                                !o.contains("rate_kib"),
                            "unsupported serving policy");
            } else if (o.contains("end")) {
                reader.finish(o);
                done = true;
            } else {
                reader.event(o);
                if (sink)
                    sink(o);
            }
        }
        require(in.eof() && done, "incomplete trace");
    } catch (const std::exception &e) {
        throw std::runtime_error(path + ":" + std::to_string(row) + ": " + e.what());
    }
    return std::move(reader.run);
}
}
