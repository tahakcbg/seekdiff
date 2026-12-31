#pragma once
#include "http.hpp"
#include <boost/json.hpp>
#include <functional>
#include <map>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>

namespace sd {
namespace json = boost::json;
struct Fd {
    int value;
    explicit Fd(int v = -1) : value(v) {}
    ~Fd() {
        if (value >= 0)
            close(value);
    }
    Fd(Fd &&other) noexcept : value(std::exchange(other.value, -1)) {}
    Fd &operator=(Fd other) noexcept {
        std::swap(value, other.value);
        return *this;
    }
};
struct File {
    Fd fd{};
    Num size = 0;
    time_t modified = 0;
    std::string tag;
};
std::string normalize_digest(std::string digest);
std::string canonical(std::string_view target);
ssize_t read_at(int fd, char *dest, size_t count, Num offset);

class Root {
    Fd root;
    bool recording;
    std::map<std::string, std::string> stamps;

  public:
    Root(const char *path, bool record);
    std::string output_path(const char *path) const;
    File open_file(const std::string &path);
    json::object fingerprints(const std::function<void()> &checkpoint);
};
}
