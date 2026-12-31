#include "report.hpp"
#include <iomanip>
#include <iostream>
#include <set>

namespace sd {
namespace {
std::string delta(Num d) {
    return (d > 0 ? "+" : "") + std::to_string(d);
}
json::object metrics(const Metrics *before, const Metrics &after) {
    json::object obj;
    for (const auto &[name, n] : after) {
        if (!before)
            obj[name] = n;
        else {
            auto old = before->at(name);
            obj[name] = {{"before", old}, {"after", n}, {"delta", n - old}};
        }
    }
    return obj;
}
std::vector<Span> selection_changes(const Profile &left, const Profile &right) {
    auto a = left.selections.begin(), a_end = left.selections.end();
    auto b = right.selections.begin(), b_end = right.selections.end();
    std::vector<Span> out;
    while (a != a_end || b != b_end) {
        auto key = b == b_end || (a != a_end && *a < *b) ? *a : *b;
        Num before = 0, after = 0;
        while (a != a_end && *a == key) {
            ++before;
            ++a;
        }
        while (b != b_end && *b == key) {
            ++after;
            ++b;
        }
        if (before != after)
            out.push_back({key.first, key.second, before, after});
    }
    return out;
}
json::array as_json(const std::vector<Span> &spans) {
    json::array ranges;
    ranges.reserve(spans.size());
    for (auto s : spans)
        ranges.emplace_back(json::object{
            {"start", s.start}, {"end", s.end}, {"before", s.before}, {"after", s.after}});
    return ranges;
}
void print_ranges(const char *label, const std::vector<Span> &spans, bool comparing, bool all) {
    if (spans.empty())
        return;
    std::cout << "  " << label << "\n";
    size_t count = 0;
    for (auto s : spans) {
        if (!all && count == 8) {
            std::cout << "    ... " << spans.size() - count << " more (--all)\n";
            break;
        }
        std::cout << "    [" << s.start << ", " << s.end << ")  ";
        if (comparing)
            std::cout << s.before << " -> ";
        std::cout << s.after << "\n";
        ++count;
    }
}

void table(const Metrics *before, const Metrics &after) {
    auto &out = std::cout;
    out << std::left << std::setw(14) << "metric" << std::right;
    if (before)
        out << std::setw(16) << "before" << std::setw(16) << "after" << std::setw(16) << "change"
            << std::setw(11) << "percent";
    else
        out << std::setw(16) << "value";
    out << "\n";
    for (auto key : {"requests", "get", "head", "full", "partial", "errors", "interrupted", "bytes",
                     "unique", "repeated", "connections", "peak", "elapsed_ns"}) {
        auto n = after.at(key);
        out << std::left << std::setw(14) << key << std::right;
        if (before) {
            auto old = before->at(key);
            out << std::setw(16) << old << std::setw(16) << n << std::setw(16) << delta(n - old);
            if (old)
                out << std::setw(10) << std::fixed << std::setprecision(1)
                    << 100.0 * double(n - old) / double(old) << "%";
            else
                out << std::setw(11) << (n ? "new" : "-");
        } else
            out << std::setw(16) << n;
        out << "\n";
    }
}
}
int report(const Run *before, const Run &after, const Options &options) {
    const bool checking = !options.limits.empty();
    if (checking && !before)
        throw std::invalid_argument("check requires a baseline");
    bool failed = false;
    std::string error;
    if (before && (before->exit || after.exit))
        error = "workload failed";
    else if (checking && (!before->totals.at("requests") || !after.totals.at("requests")))
        error = "no requests recorded";
    const bool mismatch = before && before->pacing != after.pacing;
    if (mismatch && error.empty()) {
        if (checking)
            error = "serving configurations differ";
        else
            std::cerr << "seekdiff: serving configurations differ\n";
    }
    json::object result, files, checks;
    auto old = before ? &before->totals : nullptr;
    if (options.json) {
        result["totals"] = metrics(old, after.totals);
        result["exit"] = after.exit;
        if (mismatch)
            result["serving_mismatch"] = true;
        if (after.pacing.enabled() || mismatch) {
            auto config = [](Pacing p) {
                return json::object{{"delay_ms", p.delay_ms}, {"rate_kib", p.rate_kib}};
            };
            result["pacing"] = config(after.pacing);
            if (before)
                result["baseline_pacing"] = config(before->pacing);
        }
        if (before)
            result["baseline_exit"] = before->exit;
    } else {
        if (before)
            std::cout << "baseline exit " << before->exit << "   ";
        std::cout << "workload exit " << after.exit << "\n";
        if (after.pacing.enabled() || mismatch) {
            auto print = [](Pacing p) {
                std::cout << "delay " << p.delay_ms << " ms, rate "
                          << (p.rate_kib ? std::to_string(p.rate_kib) + " KiB/s" : "unlimited")
                          << " per connection\n";
            };
            if (before)
                print(before->pacing);
            print(after.pacing);
        }
        table(old, after.totals);
    }
    std::set<std::string> paths;
    for (auto &[path, f] : after.files)
        paths.insert(path);
    if (before)
        for (auto &[path, f] : before->files)
            paths.insert(path);
    const Profile empty;
    for (auto &path : paths) {
        bool a = before && before->files.contains(path), b = after.files.contains(path);
        auto &left = a ? before->files.at(path) : empty;
        auto &right = b ? after.files.at(path) : empty;
        bool unverified = a && b && (left.hash.empty() || right.hash.empty());
        bool changed = a && b && (left.hash != right.hash || left.size != right.size);
        std::string state = !before      ? "observed"
                            : !a         ? "new"
                            : !b         ? "removed"
                            : unverified ? "unverified"
                            : changed    ? "changed"
                                         : "same";
        if (checking && changed && !options.allow_changes && error.empty())
            error = (unverified ? "fixture identity unavailable: " : "fixture changed: ") + path +
                    " (use --allow-fixture-changes for layout tests)";
        auto spans = differences(left.points, right.points);
        auto selections = selection_changes(left, right);
        if (options.json) {
            files[path] = {{"state", state},
                           {"metrics", metrics(before ? &left.metrics : nullptr, right.metrics)},
                           {"ranges", as_json(spans)},
                           {"selections", as_json(selections)}};
        } else {
            std::cout << "\n" << (path.empty() ? "(rejected path)" : path) << "  " << state;
            for (auto key : {"get", "head", "bytes", "unique", "repeated"}) {
                auto n = right.metrics.at(key);
                std::cout << "  " << key << " " << n;
                if (before)
                    std::cout << " (" << delta(n - left.metrics.at(key)) << ")";
            }
            std::cout << "\n";
            if (spans == selections)
                print_ranges("GET selections and written depth", spans, before, options.all);
            else {
                print_ranges("GET selections", selections, before, options.all);
                print_ranges("Written depth", spans, before, options.all);
            }
        }
    }
    if (error.empty()) {
        for (auto &[metric, input] : options.limits) {
            auto b = before->totals.at(metric), n = after.totals.at(metric);
            bool pass = !parse_limit(input).exceeded(b, n);
            failed |= !pass;
            if (options.json)
                checks[metric] = {{"max_increase", input}, {"passed", pass}};
            else
                std::cout << "\n"
                          << (pass ? "PASS" : "FAIL") << "  " << metric << " " << delta(n - b)
                          << "  max increase " << input << "\n";
        }
    } else
        std::cerr << "seekdiff: " << error << "\n";
    if (options.json) {
        result["files"] = std::move(files);
        if (!error.empty())
            result["error"] = error;
        if (checking)
            result["checks"] = std::move(checks);
        std::cout << json::serialize(result) << "\n";
    }
    std::cout.flush();
    if (!std::cout)
        throw std::runtime_error("cannot write report");
    if (!error.empty())
        return 2;
    return failed ? 1 : 0;
}
}
