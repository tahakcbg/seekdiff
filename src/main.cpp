#include "html.hpp"
#include "report.hpp"
#include "server.hpp"
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>

namespace {
using namespace std::literals;
constexpr auto help = R"(seekdiff 0.1.0-rc1
Usage:
  seekdiff serve ROOT
  seekdiff record --root DIR --output TRACE [--delay-ms N] [--rate-kib N] -- COMMAND [ARG...]

  seekdiff report [BEFORE] TRACE -o FILE.html [--parquet INDEX.json]...
  seekdiff inspect TRACE [--all] [--json]
  seekdiff compare BEFORE AFTER [--all] [--json]
  seekdiff check --baseline BEFORE AFTER LIMIT... [--allow-fixture-changes] [--all] [--json]

Limits accept integers or integer percentages, e.g. --max-get-increase 10%
  --max-get-increase N     --max-bytes-increase N
  --max-head-increase N    --max-requests-increase N
  --max-errors-increase N  --max-interrupted-increase N
  --max-unique-increase N  --max-repeated-increase N

The child receives SEEKDIFF_URL. Serve prints the URL and waits for Ctrl-C.
)";
int execute(int argc, char **argv) {
    if (argc == 1 || argv[1] == "--help"sv || argv[1] == "-h"sv) {
        std::cout << help;
        return argc == 1 ? 2 : 0;
    }
    std::string_view cmd = argv[1];
    if (cmd == "--version") {
        std::cout << "seekdiff 0.1.0-rc1\n";
        return 0;
    }
    if (cmd == "serve" && argc == 3)
        return sd::run(argv[2], nullptr, nullptr);
    int i = 2;
    auto value = [&]() {
        if (++i >= argc || !*argv[i] || std::string_view(argv[i]).starts_with("--"))
            throw std::runtime_error("missing option value");
        return argv[i];
    };
    if (cmd == "report") {
        std::vector<std::string> paths, indexes;
        std::string output;
        for (; i < argc; ++i) {
            std::string_view opt = argv[i];
            if ((opt == "-o" || opt == "--output") && output.empty())
                output = value();
            else if (opt == "--parquet")
                indexes.emplace_back(value());
            else if (opt.starts_with("-"))
                throw std::runtime_error("unexpected option: " + std::string(opt));
            else
                paths.emplace_back(opt);
        }
        if (paths.empty() || paths.size() > 2 || output.empty())
            throw std::runtime_error("expected report [BEFORE] TRACE -o FILE.html");
        sd::html(paths, indexes, output);
        return 0;
    }
    if (cmd == "record") {
        sd::Pacing pacing;
        auto positive = [&]() {
            auto v = sd::parse_limit(value());
            if (v.percent || !v.value)
                throw std::runtime_error("pacing requires a positive integer");
            return v.value;
        };
        const char *root = nullptr;
        const char *out = nullptr;
        for (; i < argc; ++i) {
            std::string_view opt = argv[i];
            if (opt == "--")
                break;
            if (opt == "--delay-ms" && !pacing.delay_ms)
                pacing.delay_ms = positive();
            else if (opt == "--rate-kib" && !pacing.rate_kib)
                pacing.rate_kib = positive();
            else if (opt == "--root" && !root)
                root = value();
            else if (opt == "--output" && !out)
                out = value();
            else
                throw std::runtime_error("unexpected argument: " + std::string(opt));
        }
        if (!root || !out || i + 1 >= argc)
            throw std::runtime_error("expected record --root DIR --output TRACE -- COMMAND");
        if (!pacing.valid())
            throw std::runtime_error("maximum delay 60000 ms, maximum rate 1048576 KiB/s");
        return sd::run(root, out, argv + i + 1, pacing);
    }
    if (cmd == "inspect" || cmd == "compare" || cmd == "check") {
        sd::Options options;
        std::vector<std::string> paths;
        std::string baseline;
        for (; i < argc; ++i) {
            std::string_view arg = argv[i];
            if (arg == "--json" && !options.json)
                options.json = true;
            else if (arg == "--all" && !options.all)
                options.all = true;
            else if (cmd == "check" && arg == "--baseline" && baseline.empty())
                baseline = value();
            else if (cmd == "check" && arg == "--allow-fixture-changes" && !options.allow_changes)
                options.allow_changes = true;
            else if (cmd == "check" && arg.starts_with("--max-") && arg.ends_with("-increase") &&
                     arg.size() > 15) {
                std::string key(arg.substr(6, arg.size() - 15));
                if (!sd::Profile{}.metrics.contains(key) || key == "partial" || key == "full" ||
                    options.limits.contains(key))
                    throw std::runtime_error("invalid or duplicate limit: " + key);
                auto v = value();
                sd::parse_limit(v);
                options.limits[key] = v;
            } else if (arg.starts_with("-"))
                throw std::runtime_error("unexpected option: " + std::string(arg));
            else
                paths.emplace_back(arg);
        }
        if (cmd == "inspect" && paths.size() == 1)
            return sd::report(nullptr, sd::load(paths[0]), options);
        if (cmd == "compare" && paths.size() == 2)
            baseline = paths[0];
        else if (cmd != "check" || baseline.empty() || paths.size() != 1 || options.limits.empty())
            throw std::runtime_error("invalid arguments, see seekdiff --help");
        auto before = sd::load(baseline);
        return sd::report(&before, sd::load(paths.back()), options);
    }
    throw std::runtime_error("invalid command or arguments, see seekdiff --help");
}
}
int main(int argc, char **argv) {
    try {
        return execute(argc, argv);
    } catch (const std::exception &e) {
        std::cerr << "seekdiff: " << e.what() << '\n';
        return 2;
    }
}
