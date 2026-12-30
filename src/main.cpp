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
  seekdiff record --root DIR --output TRACE -- COMMAND [ARG...]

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
    if (cmd == "record") {
        const char *root = nullptr;
        const char *out = nullptr;
        for (; i < argc; ++i) {
            std::string_view opt = argv[i];
            if (opt == "--")
                break;
            if (opt == "--root" && !root)
                root = value();
            else if (opt == "--output" && !out)
                out = value();
            else
                throw std::runtime_error("unexpected argument: " + std::string(opt));
        }
        if (!root || !out || i + 1 >= argc)
            throw std::runtime_error("expected record --root DIR --output TRACE -- COMMAND");
        return sd::run(root, out, argv + i + 1);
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
