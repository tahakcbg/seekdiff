#pragma once
#include "files.hpp"
#include <cstdio>
#include <fcntl.h>
#include <system_error>

namespace sd {
inline void check(int error, const char *operation) {
    if (error)
        throw std::system_error(error, std::generic_category(), operation);
}

class Output {
    std::string target, temporary;
    FILE *out = nullptr;

  public:
    explicit Output(const char *path) {
        if (!path)
            return;
        target = path;
        temporary = target + ".XXXXXX";
        Fd fd(mkstemp(temporary.data()));
        if (fd.value < 0)
            check(errno, path);
        if (fcntl(fd.value, F_SETFD, FD_CLOEXEC) < 0) {
            int err = errno;
            unlink(temporary.c_str());
            check(err, path);
        }
        out = fdopen(fd.value, "w");
        if (!out) {
            auto error = errno;
            unlink(temporary.c_str());
            check(error, path);
        }
        fd.value = -1;
    }
    Output(const Output &) = delete;
    ~Output() {
        if (out)
            fclose(out);
        if (!temporary.empty())
            unlink(temporary.c_str());
    }
    explicit operator bool() const {
        return out;
    }
    void append(std::string_view chunk) {
        if (fwrite(chunk.data(), 1, chunk.size(), out) != chunk.size())
            throw std::runtime_error("cannot write " + target);
    }
    void write(const json::object &o) {
        append(json::serialize(o));
        append("\n");
    }
    void publish() {
        if (fclose(std::exchange(out, nullptr)))
            check(errno, "close output");
        if (rename(temporary.c_str(), target.c_str()))
            check(errno, "save output");
        temporary.clear();
    }
};

}
