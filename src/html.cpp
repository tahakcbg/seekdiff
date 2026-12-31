#include "html.hpp"
#include "analysis.hpp"
#include "assets.hpp"
#include "output.hpp"
#include <filesystem>
#include <fstream>
#include <set>

namespace sd {
namespace {
void embed(Output &out, const json::value &value) {
    auto raw = json::serialize(value);
    std::string_view tail(raw);
    while (true) {
        auto i = tail.find('<');
        if (i == tail.npos)
            break;
        out.append(tail.substr(0, i));
        out.append("\\u003c");
        tail.remove_prefix(i + 1);
    }
    out.append(tail);
}
json::object metrics(const Metrics &m) {
    json::object o;
    for (auto &[k, n] : m)
        o[k] = std::to_string(n);
    return o;
}
void same_file(const std::string &output, const std::string &input) {
    std::error_code ec;
    if (std::filesystem::equivalent(output, input, ec))
        throw std::runtime_error("output would overwrite input");
}
json::object index_file(const std::string &path, const std::map<std::string, Num> &hashes) {
    std::ifstream input(path);
    if (!input)
        throw std::runtime_error("cannot open " + path);
    std::string raw(std::istreambuf_iterator<char>(input), {});
    auto data = json::parse(raw);
    auto &obj = data.as_object();
    auto hash = normalize_digest(std::string(obj.at("sha256").as_string()));
    auto n = obj.at("size").as_int64();
    if (obj.at("parquet").as_int64() != 1 || !hashes.contains(hash) || hashes.at(hash) != n)
        throw std::runtime_error("Parquet index does not match a recorded fixture: " + path);
    json::array regions;
    Num last = 0;
    for (const auto &item : obj.at("regions").as_array()) {
        auto &r = item.as_array();
        auto start = r.at(0).as_int64(), end = r.at(1).as_int64();
        if (start < last || end <= start || end > n)
            throw std::runtime_error("invalid Parquet region: " + path);
        last = end;
        regions.emplace_back(
            json::array{std::to_string(start), std::to_string(end), r.at(2).as_string()});
    }
    return {{"hash", hash}, {"regions", std::move(regions)}};
}
}

void html(const std::vector<std::string> &paths, const std::vector<std::string> &indexes,
          const std::string &output) {
    for (auto &path : paths)
        same_file(output, path);
    for (auto &path : indexes)
        same_file(output, path);
    Output out(output);
    out.append(prefix);
    out.append("{\"runs\":[");
    std::vector<Run> runs;
    std::set<std::string> names;
    std::map<std::string, Num> hashes;
    for (const auto &path : paths) {
        if (!runs.empty())
            out.append(",");
        out.append("{\"events\":[");
        bool first = true;
        std::map<std::string, size_t> ids;
        auto run = load(path, [&](const json::object &o) {
            if (!first)
                out.append(",");
            first = false;
            auto id =
                ids.try_emplace(std::string(o.at("path").as_string()), ids.size()).first->second;
            json::array row{id, o.at("method"), o.at("status"), o.at("complete"), o.at("range")};
            for (auto key :
                 {"request", "connection", "start_ns", "end_ns", "offset", "length", "written"})
                row.emplace_back(std::to_string(o.at(key).as_int64()));
            embed(out, row);
        });
        json::array files;
        files.resize(ids.size());
        for (auto &[name, f] : run.files) {
            names.insert(name);
            if (!f.hash.empty())
                hashes[f.hash] = f.size;
            files[ids.at(name)] = {{"path", name},
                                   {"size", std::to_string(f.size)},
                                   {"hash", f.hash},
                                   {"metrics", metrics(f.metrics)}};
        }
        out.append("],\"info\":");
        embed(out, json::object{{"name", std::filesystem::path(path).filename().string()},
                                {"exit", run.exit},
                                {"delay", run.pacing.delay_ms},
                                {"rate", run.pacing.rate_kib},
                                {"totals", metrics(run.totals)},
                                {"files", std::move(files)}});
        out.append("}");
        runs.push_back(std::move(run));
    }
    out.append("],\"coverage\":[");
    bool first = true;
    const Points empty;
    for (auto &name : names) {
        if (!first)
            out.append(",");
        first = false;
        out.append("[");
        embed(out, json::value(name));
        auto points = [&](size_t i) -> const Points & {
            if (i >= runs.size() || !runs[i].files.contains(name))
                return empty;
            return runs[i].files.at(name).points;
        };
        for (auto s : differences(points(0), points(1), true)) {
            out.append(",");
            embed(out,
                  json::array{std::to_string(s.start), std::to_string(s.end), s.before, s.after});
        }
        out.append("]");
    }
    out.append("],\"indexes\":[");
    first = true;
    for (auto &path : indexes) {
        if (!first)
            out.append(",");
        first = false;
        embed(out, index_file(path, hashes));
    }
    out.append("]}");
    out.append(suffix);
    out.publish();
}
}
